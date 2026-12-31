import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "session-renewal-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { GET } from "./src/app/api/auth/me/route.ts";
		`,
		resolveDir: root,
		sourcefile: "session-renewal-test-entry.ts",
	},
	outfile: join(directory, "entry.mjs"), bundle: true, platform: "node", format: "esm", target: "node24",
	tsconfig: join(root, "tsconfig.json"), packages: "external", logLevel: "silent",
	alias: { "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	plugins: [{
		name: "cookie-jar",
		setup(builder) {
			builder.onResolve({ filter: /^next\/headers$/ }, () => ({ path: "jar", namespace: "stub" }));
			builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
				contents: "export const cookies = async () => ({ get: (name) => globalThis.__jar[name] ? { value: globalThis.__jar[name] } : undefined }); export const headers = async () => new Headers();",
			}));
		},
	}],
});
const { SqliteDatabase, applyMigrations, createSession, GET } = await import(pathToFileURL(join(directory, "entry.mjs")).href);
const DAY = 86_400;

test("using the app restarts the 30 days, at most once a day; an ended session stays ended", async (t) => {
	const database = new SqliteDatabase(":memory:");
	t.after(() => { database.db.close(); delete globalThis.__mailflareNodeEnv; delete globalThis.__jar; });
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec("INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('a', 'a@x.test', 'h', 'A', 'user', 1)");
	globalThis.__mailflareNodeEnv = { DB: database, MAILFLARE_RUNTIME: "node" };
	const token = await createSession(globalThis.__mailflareNodeEnv, "a");
	globalThis.__jar = { ep_session: token, ep_accounts: `other.${token}` };
	const now = () => Math.floor(Date.now() / 1000);
	const daysLeft = () => Math.round((database.db.prepare("SELECT expires_at AS e FROM sessions").get().e - now()) / DAY);
	const visit = async (left) => {
		if (left !== undefined) database.db.prepare("UPDATE sessions SET expires_at = ?").run(now() + left * DAY);
		const response = await GET(new Request("https://mail.test/api/auth/me"));
		return [response.status, daysLeft(), response.headers.getSetCookie().map((cookie) => [cookie.split(";")[0], /Max-Age=2592000/.test(cookie) && /HttpOnly/.test(cookie)])];
	};
	assert.deepEqual(await visit(), [200, 30, []]);
	assert.deepEqual(await visit(3), [200, 30, [[`ep_session=${token}`, true], [`ep_accounts=other.${token}`, true]]]);
	assert.deepEqual(await visit(29.5), [200, 30, []], "renewed less than a day ago");
	assert.deepEqual(await visit(-1), [401, -1, []]);
});
