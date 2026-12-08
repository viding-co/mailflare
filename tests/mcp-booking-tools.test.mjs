import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

// The real booking tools run through the MCP server registration against the real schema; only the
// confirmation email and the unrelated tool modules are stubbed.
const { app, newDatabase } = await loadApp("mcp-booking-tools", `export { createMailflareMcpHandler } from "./src/lib/mcp/server.ts";`, { mocks: {
	"@modelcontextprotocol/server": `
		export class McpServer { constructor() { this.tools = new Map(); } registerTool(name, config, handler) { this.tools.set(name, handler); } }
		export const createMcpHandler = (factory) => factory();
	`,
	"@/lib/booking/confirmation": `export const sendBookingConfirmation = async (env, input) => { (globalThis.sentConfirmations ??= []).push(input); return true; };`,
	"@/lib/agent/tools": `export const EMAIL_TOOL_NAMES = []; export const emailToolDescriptions = { edit_draft: "" }; export const emailToolSchemas = { edit_draft: { shape: {} } }; export const runEmailTool = () => { throw new Error("not under test"); };`,
	"@/lib/agent/edit-draft": `export const editAgentDraft = () => { throw new Error("not under test"); };`,
	"@/lib/agent/approvals/utils": `export const requestAgentSend = () => { throw new Error("not under test"); }; export const getAgentSendRequest = () => { throw new Error("not under test"); }; export const confirmAgentSend = () => { throw new Error("not under test"); };`,
	"@/lib/calendar/tools": `export const CALENDAR_TOOL_NAMES = []; export const calendarToolDescriptions = {}; export const calendarToolSchemas = {}; export const calendarToolScope = () => "mcp:calendar-read"; export const runCalendarTool = () => { throw new Error("not under test"); };`,
	"./admin-tools": `export const registerAdminMcpTools = () => {};`,
} });

const user = (id) => ({ id, email: `${id}@example.com`, name: id, role: "user", calendarEnabled: true, timeZone: "UTC" });
const intro = { name: "Intro call", durationMinutes: 30, weekdays: [0, 1, 2, 3, 4, 5, 6], timeRanges: [{ startTime: "09:00", endTime: "17:00" }], timeZone: "UTC" };

async function setup(t) {
	globalThis.sentConfirmations = [];
	const { env, sqlite } = await newDatabase(t, sharedMailboxSeed("read_only"));
	const as = (id, scopes = ["mcp:calendar-read", "mcp:calendar-write"]) => {
		const server = app.createMailflareMcpHandler(env, { keyId: `key-${id}`, user: user(id), scopes, mailboxIds: [] }, "http://localhost", "");
		return async (name, args = {}) => {
			const result = await server.tools.get(name)(args);
			return { data: JSON.parse(result.content[0].text), isError: !!result.isError };
		};
	};
	return { as, sqlite };
}

test("create, list and partially update a booking event", async (t) => {
	const { as } = await setup(t);
	const call = as("delegate");
	const created = await call("create_booking_event", { ...intro, enabled: true });
	assert.equal(created.isError, false, JSON.stringify(created.data));
	assert.equal(created.data.event.slug, "intro-call");
	assert.equal(created.data.event.publicUrl, "http://localhost/c/delegate/intro-call");
	assert.deepEqual(created.data.event.hostIds, ["delegate"]);

	const eventId = created.data.event.id;
	const updated = await call("update_booking_event", { eventId, durationMinutes: 60 });
	assert.equal(updated.isError, false, JSON.stringify(updated.data));
	assert.equal(updated.data.event.durationMinutes, 60);
	assert.equal(updated.data.event.name, "Intro call");
	assert.deepEqual(updated.data.event.timeRanges, intro.timeRanges);
	assert.equal(updated.data.event.enabled, true);

	const invalid = await call("update_booking_event", { eventId, timeRanges: [{ startTime: "09:00", endTime: "09:30" }] });
	assert.equal(invalid.isError, true);
	assert.match(invalid.data.error, /valid booking details/);

	const duplicate = await call("create_booking_event", intro);
	assert.equal(duplicate.isError, true);
	assert.match(duplicate.data.error, /already in use/);

	const listed = await call("list_booking_events");
	assert.equal(listed.data.pageUrl, "http://localhost/c/delegate");
	assert.deepEqual(listed.data.events.map((event) => [event.id, event.durationMinutes]), [[eventId, 60]]);
});

test("updating a booking event keeps its co-hosts set in the app", async (t) => {
	const { as, sqlite } = await setup(t);
	const call = as("delegate");
	const { data } = await call("create_booking_event", intro);
	sqlite.prepare("UPDATE booking_events SET host_ids = ? WHERE id = ?").run(JSON.stringify(["delegate", "author"]), data.event.id);
	const updated = await call("update_booking_event", { eventId: data.event.id, enabled: true });
	assert.deepEqual(updated.data.event.hostIds, ["delegate", "author"]);
	assert.equal(sqlite.prepare("SELECT host_ids FROM booking_events WHERE id = ?").get(data.event.id).host_ids, JSON.stringify(["delegate", "author"]));
});

test("another user's booking event cannot be read, changed or deleted", async (t) => {
	const { as, sqlite } = await setup(t);
	const { data } = await as("author")("create_booking_event", intro);
	const call = as("delegate");
	for (const [name, args] of [["get_booking_slots", {}], ["update_booking_event", { enabled: true }], ["delete_booking_event", {}]]) {
		const result = await call(name, { eventId: data.event.id, ...args });
		assert.equal(result.isError, true, name);
		assert.equal(result.data.error, "Booking event not found", name);
	}
	assert.equal(sqlite.prepare("SELECT enabled FROM booking_events WHERE id = ?").get(data.event.id).enabled, 0);
});

test("booking an open slot adds the meeting once and sends the guest confirmation", async (t) => {
	const { as, sqlite } = await setup(t);
	const call = as("delegate");
	const { data } = await call("create_booking_event", { ...intro, enabled: true });
	const { data: open } = await call("get_booking_slots", { eventId: data.event.id, limit: 3 });
	assert.equal(open.slots.length, 3);
	const [slot] = open.slots;

	const booking = { eventId: data.event.id, startsAt: slot.startsAt, guestName: "Guest", guestEmail: "Guest@Example.net", guestEmails: ["guest@example.net", "boss@example.net"] };
	const booked = await call("book_booking_slot", booking);
	assert.equal(booked.isError, false, JSON.stringify(booked.data));
	assert.deepEqual(booked.data, { booked: true, eventId: data.event.id, startsAt: slot.startsAt, endsAt: slot.endsAt, confirmationSent: true });
	const rows = sqlite.prepare("SELECT user_id, title, attendees FROM calendar_events").all();
	assert.deepEqual(rows.map((row) => ({ ...row })), [{ user_id: "delegate", title: "Intro call with Guest", attendees: JSON.stringify(["guest@example.net", "boss@example.net"]) }]);
	assert.equal(globalThis.sentConfirmations.length, 1);
	assert.equal(globalThis.sentConfirmations[0].guestEmail, "guest@example.net");

	const again = await call("book_booking_slot", booking);
	assert.equal(again.isError, true);
	assert.match(again.data.error, /not available/);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 1);
	assert.equal(globalThis.sentConfirmations.length, 1);
});

test("a booking event that is off cannot be booked", async (t) => {
	const { as, sqlite } = await setup(t);
	const call = as("delegate");
	const { data } = await call("create_booking_event", intro);
	assert.equal(data.event.enabled, false);
	const { data: open } = await call("get_booking_slots", { eventId: data.event.id, limit: 1 });
	const result = await call("book_booking_slot", { eventId: data.event.id, startsAt: open.slots[0].startsAt, guestName: "Guest", guestEmail: "guest@example.net" });
	assert.equal(result.isError, true);
	assert.match(result.data.error, /is off/);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 0);
});

test("a read-only calendar key lists booking events but cannot change or book them", async (t) => {
	const { as, sqlite } = await setup(t);
	const { data } = await as("delegate")("create_booking_event", { ...intro, enabled: true });
	const readOnly = as("delegate", ["mcp:calendar-read"]);
	assert.equal((await readOnly("list_booking_events")).data.events.length, 1);
	for (const name of ["create_booking_event", "update_booking_event", "delete_booking_event", "book_booking_slot"]) {
		const result = await readOnly(name, { ...intro, eventId: data.event.id });
		assert.equal(result.data.error, "Permission denied", name);
	}
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM booking_events").get().n, 1);
});
