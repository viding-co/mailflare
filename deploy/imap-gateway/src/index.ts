import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { assignUids, createTables, type UidRequest } from "./uids.ts";

interface Env {
	GATEWAY: DurableObjectNamespace<Gateway>;
	MAILFLARE: Fetcher;
	VERSION: WorkerVersionMetadata;
	TLS_CERT: string;
	TLS_KEY: string;
	SMTP_HOST: string;
	MAILFLARE_URL: string;
}

declare global {
	namespace Cloudflare {
		// Types ctx.exports.
		interface GlobalProps {
			mainModule: typeof import("./index.ts");
		}
	}
}

const PORT = 993;
/** Keeps downloaded messages on the container's disk between connections. */
const INACTIVITY_TIMEOUT_MS = 60 * 60 * 1000;
const SOCKET_OPTIONS: SocketOptions = { allowHalfOpen: true, secureTransport: "off" };

/** Forwards the encrypted bytes unchanged. Pro zones get no TLS termination from Spectrum, so the container does it. */
async function pipe(client: Socket, upstream: Socket) {
	try {
		await Promise.all([client.readable.pipeTo(upstream.writable), upstream.readable.pipeTo(client.writable)]);
	} finally {
		await Promise.allSettled([client.close(), upstream.close()]);
	}
}

/** The container has no internet access. These two hosts are all it can reach. */
export class Outbound extends WorkerEntrypoint<Env> {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.hostname === "uids.internal") {
			return Response.json(await this.env.GATEWAY.getByName("gateway").assignUids(await request.json<UidRequest[]>()));
		}
		if (url.hostname === "mailflare.internal" && url.pathname.startsWith("/jmap/")) {
			return this.env.MAILFLARE.fetch(new Request(this.env.MAILFLARE_URL + url.pathname + url.search, request));
		}
		return new Response("Not found", { status: 404 });
	}
}

export class Gateway extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		createTables(ctx.storage.sql);
		// A restarted Durable Object forgets the timeout, and its container would stop within seconds.
		const container = ctx.container;
		if (container?.running) void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
	}

	assignUids(requests: UidRequest[]) {
		return this.ctx.storage.transactionSync(() => requests.map((request) => assignUids(this.ctx.storage.sql, request)));
	}

	async connect(socket: Socket): Promise<void> {
		await this.ctx.blockConcurrencyWhile(() => this.start());
		await pipe(socket, this.ctx.container!.getTcpPort(PORT).connect(`10.0.0.1:${PORT}`, SOCKET_OPTIONS));
	}

	/** A new deployment restarts the container, so it picks up a new image or certificate. */
	private async start() {
		const container = this.ctx.container!;
		const version = this.env.VERSION.id;
		if (container.running) {
			if ((await this.ctx.storage.get("version")) === version) return;
			await container.destroy();
		}
		const { TLS_CERT, TLS_KEY, SMTP_HOST } = this.env;
		const outbound = this.ctx.exports.Outbound({});
		await container.interceptOutboundHttp("mailflare.internal", outbound);
		await container.interceptOutboundHttp("uids.internal", outbound);
		container.start({
			image: container.images.gateway,
			instance: "lite",
			enableInternet: false,
			env: { TLS_CERT, TLS_KEY, SMTP_HOST, JMAP_URL: "http://mailflare.internal", UIDS_URL: "http://uids.internal/", GOMEMLIMIT: "200MiB" },
		});
		await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
		await this.ctx.storage.put("version", version);
		const started = Date.now();
		for (let attempt = 1; ; attempt++) {
			try {
				await container.getTcpPort(8080).fetch("http://gateway/");
				console.log(`Container ready after ${Date.now() - started} ms`);
				return;
			} catch (error) {
				if (attempt === 80) throw error;
				await scheduler.wait(250);
			}
		}
	}
}

export default {
	async connect(socket: Socket, env: Env): Promise<void> {
		const { remoteAddress } = await socket.opened;
		const upstream = env.GATEWAY.getByName("gateway").connect(`gateway:${PORT}`, SOCKET_OPTIONS);
		await upstream.opened;
		// The container limits failed logins per client, and only the Worker knows who connected.
		const ip = (remoteAddress ?? "unknown").replace(/:\d+$/, "");
		const writer = upstream.writable.getWriter();
		await writer.write(new TextEncoder().encode(`${ip}\n`));
		writer.releaseLock();
		await pipe(socket, upstream);
	},
};
