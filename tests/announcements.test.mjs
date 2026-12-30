import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import PostalMime from "postal-mime";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "announcements-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { runDueAnnouncements } from "./src/lib/announcements/service.ts";
			export * as list from "./src/app/api/announcements/route.ts";
			export * as detail from "./src/app/api/announcements/[id]/route.ts";
			export * as pending from "./src/app/api/announcements/pending/route.ts";
			export * as acknowledge from "./src/app/api/announcements/[id]/acknowledge/route.ts";
		`,
		resolveDir: root,
		sourcefile: "announcements-test-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	plugins: [{
		name: "no-request-scope",
		setup(builder) {
			builder.onResolve({ filter: /i18n\/server$/ }, () => ({ path: "i18n-server", namespace: "stub" }));
			builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: 'export const getServerTranslator = async () => (key, vars) => key + " " + vars.url;' }));
		},
	}],
	logLevel: "silent",
});
const { SqliteDatabase, applyMigrations, createSession, runDueAnnouncements, list, detail, pending, acknowledge } = await import(pathToFileURL(join(directory, "entry.mjs")).href);
const context = (id) => ({ params: Promise.resolve({ id }) });

async function fixture(t) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	const addUser = sql.prepare("INSERT INTO users (id, email, password_hash, name, role, disabled, created_at) VALUES (?, ?, 'hash', ?, ?, ?, 1)");
	for (const row of [
		["hr", "hr@one.test", "HR Víding", "admin", 0],
		["ani", "ani@one.test", "Ani", "user", 0],
		["budi", "budi@one.test", "Budi", "user", 0],
		["tanpa", "tanpa@one.test", "Tanpa Mailbox", "user", 0],
		["keluar", "keluar@one.test", "Keluar", "user", 1],
	]) addUser.run(...row);
	sql.exec(`
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('one', 'hr', 'one.test', 'z', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
			('m-hr', 'hr', 'one', 'hr', 'personal', 1), ('m-ani', 'ani', 'one', 'ani', 'personal', 1), ('m-ani2', 'ani', 'one', 'sales', 'personal', 1),
			('m-budi', 'budi', 'one', 'budi', 'personal', 1), ('m-keluar', 'keluar', 'one', 'keluar', 'personal', 1), ('m-shared', 'hr', 'one', 'info', 'shared', 1);
	`);
	const objects = new Map();
	const broken = new Set();
	const env = {
		DB: database, MAILFLARE_RUNTIME: "node", APP_URL: "https://mail.test",
		BUCKET: {
			async put(key, data) {
				if ([...broken].some((prefix) => key.startsWith(prefix))) throw new Error("bucket down");
				objects.set(key, typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data));
			},
			async get(key) {
				const bytes = objects.get(key);
				return bytes ? { text: async () => new TextDecoder().decode(bytes), arrayBuffer: async () => bytes.slice().buffer } : null;
			},
			async delete(keys) { for (const key of [keys].flat()) objects.delete(key); },
		},
	};
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	const sessions = Object.fromEntries(await Promise.all(["hr", "ani", "budi", "tanpa"].map(async (id) => [id, await createSession(env, id)])));
	const request = (actor, path, method = "GET", body) => new Request(`https://mail.test/api/announcements${path}`, {
		method, body, headers: { Authorization: `Bearer ${sessions[actor]}`, Origin: "https://mail.test" },
	});
	const send = (fields = {}, files = [], actor = "hr") => {
		const form = new FormData();
		for (const [key, value] of Object.entries({ subject: "Libur é", body: "Kantor tutup.\nSenin – Selasa", requireAck: "false", ...fields })) form.set(key, value);
		for (const file of files) form.append("files", file);
		return list.POST(request(actor, "", "POST", form));
	};
	const inboxes = () => sql.prepare("SELECT mailbox_id, read, status, subject, from_addr, to_addr, text_body FROM messages ORDER BY mailbox_id").all();
	return {
		sql, env, objects, broken, request, send, inboxes,
		pending: async (actor) => (await (await pending.GET(request(actor, "/pending"))).json()).announcements,
		detail: async (id) => (await (await detail.GET(request("hr", `/${id}`), context(id))).json()).announcement,
		acknowledge: (actor, id) => acknowledge.POST(request(actor, `/${id}/acknowledge`, "POST"), context(id)),
	};
}

test("everyone with an active account gets one copy in their own inbox, attachments included", async (t) => {
	const f = await fixture(t);
	const bytes = new Uint8Array(5000).map((_, index) => index % 256);
	const response = await f.send({}, [new File([bytes], "tata tertib é.pdf", { type: "application/pdf" })]);
	assert.equal(response.status, 201);
	const { announcement } = await response.json();
	assert.deepEqual([announcement.status, announcement.recipientCount, announcement.readCount], ["sent", 4, 1]);
	assert.deepEqual(await f.pending("hr"), [], "the author is not asked to confirm");
	const copies = f.inboxes();
	assert.deepEqual(copies.map((row) => row.mailbox_id), ["m-ani", "m-budi", "m-hr"]);
	const [ani] = copies;
	assert.deepEqual([ani.read, ani.status, ani.subject, ani.to_addr], [0, "received", "Libur é", "ani@one.test"]);
	assert.match(ani.from_addr, /HR Víding.*hr@one\.test/);
	assert.match(ani.text_body, /Kantor tutup\.\r?\nSenin – Selasa/);
	const rawKey = f.sql.prepare("SELECT raw_r2_key AS k FROM messages WHERE mailbox_id = 'm-ani'").get().k;
	const mail = await PostalMime.parse(f.objects.get(rawKey));
	assert.equal(mail.attachments[0].filename, "tata tertib é.pdf");
	assert.deepEqual(new Uint8Array(mail.attachments[0].content), bytes);
	assert.equal([...f.objects.keys()].some((key) => key.startsWith("announcements/")), false);
});

test("reading the email counts as read, and confirming needs the web app", async (t) => {
	const f = await fixture(t);
	const { announcement: { id } } = await (await f.send({ requireAck: "true", recipientIds: JSON.stringify(["ani", "budi", "tanpa", "keluar"]) })).json();
	assert.match(f.inboxes()[0].text_body, /emailConfirmNote https:\/\/mail\.test/);
	assert.deepEqual(await f.pending("hr"), []);
	assert.equal((await f.pending("tanpa"))[0].messageId, null);
	f.sql.exec("UPDATE messages SET read = 1 WHERE mailbox_id = 'm-ani'"); // as a mail app does
	assert.equal((await f.pending("ani")).length, 1);
	assert.equal((await f.acknowledge("budi", id)).status, 200);
	assert.equal((await f.acknowledge("budi", id)).status, 200);
	assert.equal((await f.acknowledge("hr", id)).status, 404);
	assert.deepEqual(await f.pending("budi"), []);
	assert.equal(f.sql.prepare("SELECT read FROM messages WHERE mailbox_id = 'm-budi'").get().read, 1);
	const item = await f.detail(id);
	assert.deepEqual([item.recipientCount, item.readCount, item.acknowledgedCount], [3, 2, 1]);
	assert.deepEqual(item.recipients.map((row) => [row.userId, row.read, !!row.acknowledgedAt]), [["ani", true, false], ["budi", true, true], ["tanpa", false, false]]);
});

test("without a confirmation, the dialog is skipped once the email was opened", async (t) => {
	const f = await fixture(t);
	await f.send();
	assert.equal((await f.pending("ani")).length, 1);
	f.sql.exec("UPDATE messages SET read = 1 WHERE mailbox_id = 'm-ani'");
	assert.deepEqual(await f.pending("ani"), []);
});

test("a scheduled announcement waits, can be cancelled, and is sent once", async (t) => {
	const f = await fixture(t);
	const at = new Date(Date.now() + 3600_000);
	const create = async () => (await (await f.send({ scheduledAt: at.toISOString() })).json()).announcement;
	const cancelled = await create();
	assert.equal(cancelled.status, "scheduled");
	const remove = (id) => detail.DELETE(f.request("hr", `/${id}`, "DELETE"), context(id));
	assert.equal((await remove(cancelled.id)).status, 200);
	const { id } = await create();
	await runDueAnnouncements(f.env, new Date(at.getTime() - 1000));
	assert.equal(f.inboxes().length, 0);
	assert.deepEqual(await f.pending("ani"), []);
	await Promise.all([runDueAnnouncements(f.env, at), runDueAnnouncements(f.env, at)]);
	await runDueAnnouncements(f.env, new Date(at.getTime() + 3600_000));
	assert.equal(f.inboxes().length, 3);
	assert.equal((await f.detail(id)).status, "sent");
	assert.equal((await remove(id)).status, 409);
	assert.equal((await f.send({ scheduledAt: new Date(Date.now() - 1000).toISOString() })).status, 400);
});

test("an interrupted delivery is finished later without second copies", async (t) => {
	const f = await fixture(t);
	t.mock.method(console, "error", () => {});
	const put = f.env.BUCKET.put;
	let stored = 0;
	f.env.BUCKET.put = async (key, data) => {
		if (key.startsWith("imports/") && ++stored > 1) throw new Error("bucket down");
		return put(key, data);
	};
	const { announcement } = await (await f.send()).json();
	assert.equal(announcement.status, "sending");
	assert.equal(f.inboxes().length, 1);
	f.env.BUCKET.put = put;
	await runDueAnnouncements(f.env, new Date());
	assert.equal(f.inboxes().length, 1, "a running delivery is left alone");
	await runDueAnnouncements(f.env, new Date(Date.now() + 11 * 60_000));
	assert.equal(f.inboxes().length, 3);
	assert.equal((await f.detail(announcement.id)).status, "sent");
});

test("only administrators send, and incomplete or oversized announcements are refused", async (t) => {
	const f = await fixture(t);
	assert.equal((await f.send({}, [], "ani")).status, 403);
	assert.equal((await list.GET(f.request("ani", ""))).status, 403);
	assert.equal((await detail.GET(f.request("ani", "/x"), context("x"))).status, 403);
	assert.equal((await f.send({ subject: " " })).status, 400);
	assert.equal((await f.send({ recipientIds: "[]" })).status, 400);
	assert.equal((await f.send({ recipientIds: '["keluar"]' })).status, 400);
	assert.equal((await f.send({}, [new File([new Uint8Array(7 * 1024 * 1024 + 1)], "besar.zip")])).status, 413);
	assert.equal(f.inboxes().length, 0);
	assert.equal(f.sql.prepare("SELECT count(*) AS n FROM announcements").get().n, 0);
	assert.equal(f.objects.size, 0);
});
