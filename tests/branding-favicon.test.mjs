import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "branding-favicon-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { PUT } from "./src/app/api/branding/route.ts";
			export { getBrandingIconResponse } from "./src/lib/branding/icon-response.ts";
		`,
		resolveDir: root,
		sourcefile: "branding-favicon-test-entry.ts",
	},
	outfile: join(directory, "entry.mjs"), bundle: true, platform: "node", format: "esm", target: "node24",
	tsconfig: join(root, "tsconfig.json"), packages: "external", logLevel: "silent",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
});
const { SqliteDatabase, applyMigrations, createSession, PUT, getBrandingIconResponse } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

test("the tab icon follows the app icon until it gets its own, and again after a reset", async (t) => {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('p', 'p@x.test', 'h', 'P', 'admin', 1, 1), ('a', 'a@x.test', 'h', 'A', 'admin', 0, 1);
		INSERT INTO license_settings (id, instance_id, plan, state, features, updated_at) VALUES ('default', 'x', 'team', 'active', '[]', 1)`);
	const objects = new Map();
	const env = {
		DB: database, MAILFLARE_RUNTIME: "node",
		ASSETS: { fetch: async () => new Response("packaged") },
		BUCKET: {
			async put(key, data, options) { objects.set(key, { body: new Uint8Array(data), httpMetadata: options.httpMetadata }); },
			async get(key) { return objects.get(key) ?? null; },
			async delete(key) { objects.delete(key); },
		},
	};
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	const save = async (fields, actor = "p") => {
		const form = new FormData();
		form.set("appName", "Viding");
		for (const [key, value] of Object.entries(fields)) form.set(key, value);
		return (await PUT(new Request("https://mail.test/api/branding", { method: "PUT", body: form, headers: { Authorization: `Bearer ${await createSession(env, actor)}`, Origin: "https://mail.test" } }))).status;
	};
	const shown = async (use) => {
		const response = await getBrandingIconResponse(env, use);
		return [await response.text(), response.headers.get("Content-Type")];
	};
	const file = (text, type) => new File([text], "icon", { type });

	assert.equal((await shown("favicon"))[0], "packaged");
	assert.equal(await save({ icon: file("logo", "image/png") }), 200);
	assert.deepEqual(await shown("favicon"), ["logo", "image/png"]);
	assert.equal(await save({ favicon: file("tab", "image/x-icon") }), 200);
	assert.deepEqual([await shown("favicon"), await shown("app")], [["tab", "image/x-icon"], ["logo", "image/png"]]);
	assert.equal(await save({ favicon: file("<svg onload=alert(1)>", "image/svg+xml") }), 400);
	assert.equal(await save({ favicon: file("x", "image/png") }, "a"), 403);
	assert.equal(await save({}), 200);
	assert.equal((await shown("favicon"))[0], "tab");
	assert.equal(await save({ removeFavicon: "true" }), 200);
	assert.equal((await shown("favicon"))[0], "logo");
});
