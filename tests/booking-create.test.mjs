import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-booking-create-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createBookedCalendarEvents } from "./src/lib/booking/create.ts";
		`,
		resolveDir: root,
		sourcefile: "booking-create-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
});
const { SqliteDatabase, applyMigrations, createBookedCalendarEvents } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

const START = "2030-01-07T10:00:00.000Z";
const END = "2030-01-07T11:00:00.000Z";
const bookingEvent = { hostIds: ["host"], name: "Intro", location: "", color: "#2563eb", timeZone: "UTC" };

async function fixture(t, responseStatus) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec("INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('host', 'host@example.com', 'hash', 'Host', 1)");
	database.db
		.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, response_status, created_at, updated_at) VALUES ('busy', 'host', 'Busy', ?, ?, ?, 1, 1)")
		.run(Date.parse(START) / 1000, Date.parse(END) / 1000, responseStatus);
	return { DB: database };
}

test("an unanswered invitation does not block a booking, matching the slot list", async (t) => {
	const env = await fixture(t, "needs-action");
	assert.equal((await createBookedCalendarEvents(env, bookingEvent, "Guest", "guest@example.net", START, END))?.length, 1);
});

test("an accepted or own event still blocks the slot", async (t) => {
	for (const status of [null, "accepted"]) {
		const env = await fixture(t, status);
		assert.equal(await createBookedCalendarEvents(env, bookingEvent, "Guest", "guest@example.net", START, END), null, String(status));
	}
});

test("a booking succeeds when the driver also counts rows written by triggers, as D1 does", async (t) => {
	const { DB } = await fixture(t, "needs-action");
	// D1's meta.changes includes the dav_changes row the calendar_events insert trigger writes.
	const totalChanges = () => DB.db.prepare("SELECT total_changes() AS n").get().n;
	const prepare = DB.prepare.bind(DB);
	const d1 = Object.assign(Object.create(DB), {
		prepare: (query) => {
			const wrap = (statement) => Object.assign(Object.create(statement), {
				bind: (...values) => wrap(statement.bind(...values)),
				run: async () => {
					const before = totalChanges();
					const result = await statement.run();
					return { ...result, meta: { ...result.meta, changes: totalChanges() - before } };
				},
			});
			return wrap(prepare(query));
		},
	});
	assert.equal((await createBookedCalendarEvents({ DB: d1 }, bookingEvent, "Guest", "guest@example.net", START, END))?.length, 1);
	assert.equal(DB.db.prepare("SELECT count(*) AS n FROM calendar_events WHERE title = 'Intro with Guest'").get().n, 1);
});
