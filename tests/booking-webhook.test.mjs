import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

// Real booking tools, public booking route, webhook routes and webhook delivery run against the real schema.
// Only identity, step-up, DNS, the confirmation email and the outbound fetch are stubbed.
const { app, newDatabase } = await loadApp("booking-webhook", `
	export { createMailflareMcpHandler } from "./src/lib/mcp/server.ts";
	export { parseBookingEventInput, parseBookingQuestions } from "./src/lib/booking/utils.ts";
	export * as publicBooking from "./src/app/api/public/booking/[eventId]/route.ts";
	export * as bookingRoute from "./src/app/api/booking/route.ts";
	export * as bookingItemRoute from "./src/app/api/booking/[eventId]/route.ts";
	export * as webhooksRoute from "./src/app/api/webhooks/route.ts";
	export * as webhookRoute from "./src/app/api/webhooks/[id]/route.ts";
	export * as webhookTestRoute from "./src/app/api/webhooks/[id]/test/route.ts";
	export * as webhookDeliveriesRoute from "./src/app/api/webhooks/[id]/deliveries/route.ts";
`, { mocks: {
	"@modelcontextprotocol/server": `
		export class McpServer { constructor() { this.tools = new Map(); } registerTool(name, config, handler) { this.tools.set(name, handler); } }
		export const createMcpHandler = (factory) => factory();
	`,
	"@/lib/booking/confirmation": `export const sendBookingConfirmation = async () => true;`,
	"@/lib/agent/tools": `export const EMAIL_TOOL_NAMES = []; export const emailToolDescriptions = { edit_draft: "" }; export const emailToolSchemas = { edit_draft: { shape: {} } }; export const runEmailTool = () => { throw new Error("not under test"); };`,
	"@/lib/agent/edit-draft": `export const editAgentDraft = () => { throw new Error("not under test"); };`,
	"@/lib/agent/approvals/utils": `export const requestAgentSend = () => { throw new Error("not under test"); }; export const getAgentSendRequest = () => { throw new Error("not under test"); }; export const confirmAgentSend = () => { throw new Error("not under test"); };`,
	"@/lib/calendar/tools": `export const CALENDAR_TOOL_NAMES = []; export const calendarToolDescriptions = {}; export const calendarToolSchemas = {}; export const calendarToolScope = () => "mcp:calendar-read"; export const runCalendarTool = () => { throw new Error("not under test"); };`,
	"./admin-tools": `export const registerAdminMcpTools = () => {};`,
	"@/lib/dns-query": `export async function queryDns(name, type) { return type === "A" ? ["93.184.216.34"] : []; }`,
	"@/lib/cloudflare": `export const getEnv = () => globalThis.testEnv;`,
	"@/lib/api/auth": `
		import { NextResponse } from "next/server";
		export async function requireSessionUser() {
			const user = globalThis.testUser;
			return user ? { user, error: null } : { user: null, error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
		}
	`,
	"@/lib/auth/origin": `export const hasValidSessionMutationOrigin = () => true;`,
	"@/lib/auth/session": `export const getSessionTokenFromRequestHeaders = () => "session";`,
	"@/lib/auth/webauthn/authorize": `export const authorizeSecurityChange = async () => !globalThis.denyStepUp;`,
	"@/lib/auth/cookies": `export const getCurrentUser = async () => globalThis.testUser;`,
	"@/lib/licenses/service": `export const getLicenseEntitlements = async () => ({ canShareMailboxes: false });`,
	"@/lib/auth/rate-limit": `export const allowBookingAttempt = async () => true;`,
} });

const mcpUser = (id) => ({ id, email: `${id}@example.com`, name: id, role: "user", calendarEnabled: true, timeZone: "UTC" });
const intro = { name: "Intro call", durationMinutes: 30, weekdays: [0, 1, 2, 3, 4, 5, 6], timeRanges: [{ startTime: "09:00", endTime: "17:00" }], timeZone: "UTC", enabled: true, location: "Room 1" };
const HR_TOKEN = "hr-secret-token";

async function setup(t) {
	const { env, sqlite } = await newDatabase(t, `${sharedMailboxSeed("read_only")}
		UPDATE users SET is_primary_admin = 1 WHERE id = 'admin';
		INSERT INTO webhooks (id, user_id, url, secret, events, enabled, max_attempts, auth_token, created_at) VALUES
			('hook-admin', 'admin', 'https://admin.example.com/in', 's1', '["booking.created"]', 1, 1, NULL, 1),
			('hook-hr', 'delegate', 'https://hr.example.com/in', 's2', '["booking.created"]', 1, 1, '${HR_TOKEN}', 2),
			('hook-cohost', 'author', 'https://cohost.example.com/in', 's3', '["booking.created"]', 1, 1, NULL, 3);
	`);
	const posted = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		posted.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
		return new Response("ok", { status: 200 });
	});
	globalThis.testEnv = { ...env, OUTBOUND_QUEUE: { send: async () => {} } };
	globalThis.testUser = null;
	globalThis.denyStepUp = false;
	const errors = [];
	t.mock.method(console, "error", (...args) => { errors.push(args); });
	const as = (id) => {
		const server = app.createMailflareMcpHandler(globalThis.testEnv, { keyId: `key-${id}`, user: mcpUser(id), scopes: ["mcp:calendar-read", "mcp:calendar-write"], mailboxIds: [] }, "http://localhost", "");
		return async (name, args = {}) => {
			const result = await server.tools.get(name)(args);
			return { data: JSON.parse(result.content[0].text), isError: !!result.isError };
		};
	};
	return { sqlite, posted, errors, as };
}

async function openEvent(call, overrides = {}) {
	const { data } = await call("create_booking_event", { ...intro, ...overrides });
	const { data: open } = await call("get_booking_slots", { eventId: data.event.id, limit: 3 });
	return { eventId: data.event.id, slots: open.slots };
}

const mcpBooking = (eventId, slot) => ({ eventId, startsAt: slot.startsAt, guestName: "Guest", guestEmail: "Guest@Example.net", guestEmails: ["boss@example.net"], notes: "Hello" });
const publicRequest = (eventId, slot, extra) => new Request(`http://localhost/api/public/booking/${eventId}`, { method: "POST", body: JSON.stringify({ name: "Guest", email: "guest@example.net", startsAt: slot.startsAt, guestEmails: "boss@example.net", notes: "Hello", ...extra }) });
const bookPublic = (eventId, slot, extra = {}) => app.publicBooking.POST(publicRequest(eventId, slot, extra), { params: Promise.resolve({ eventId }) });

const questions = [
	{ id: "wa", label: "WA number", type: "phone", required: true },
	{ id: "why", label: "Why", type: "long_text" },
	{ id: "nick", label: "Nickname", type: "short_text" },
];
const calendarRows = (sqlite) => sqlite.prepare("SELECT id, user_id, description FROM calendar_events ORDER BY user_id").all().map((row) => ({ ...row }));

test("an MCP booking sends booking.created to the event owner's webhook only, in Calendly-style fields", async (t) => {
	const { as, posted, sqlite } = await setup(t);
	const call = as("delegate");
	const { eventId, slots } = await openEvent(call, { questions });
	sqlite.prepare("UPDATE booking_events SET host_ids = ? WHERE id = ?").run(JSON.stringify(["delegate", "author"]), eventId);

	const booked = await call("book_booking_slot", { ...mcpBooking(eventId, slots[0]), guestTimeZone: "Asia/Jakarta", answers: { why: "  Because  ", wa: "+62 812-3456-7890", ghost: "ignored" } });
	assert.equal(booked.isError, false, JSON.stringify(booked.data));

	assert.deepEqual(posted.map((request) => request.url), ["https://hr.example.com/in"]);
	const [request] = posted;
	assert.equal(request.headers.Authorization, `Bearer ${HR_TOKEN}`);
	assert.ok(request.headers["X-Email-Platform-Signature"]);
	assert.equal(request.headers["X-Email-Platform-Event"], "booking.created");
	const rows = calendarRows(sqlite);
	assert.equal(rows.length, 2);
	assert.deepEqual(request.body, { type: "booking.created", data: {
		name: "Guest",
		email: "guest@example.net",
		start_time: slots[0].startsAt,
		end_time: slots[0].endsAt,
		timezone: "Asia/Jakarta",
		invitee: { name: "Guest", email: "guest@example.net", timezone: "Asia/Jakarta" },
		guests: ["boss@example.net"],
		questions_and_answers: [
			{ question: "WA number", answer: "+62 812-3456-7890" },
			{ question: "Why", answer: "Because" },
			{ question: "Notes", answer: "Hello" },
		],
		event_type: { id: eventId, name: "Intro call", slug: "intro-call", url: "http://localhost/c/delegate/intro-call", duration_minutes: 30, location: "Room 1", timezone: "UTC" },
		owner: { id: "delegate", email: "delegate@example.com", name: "Delegate" },
		hosts: [{ id: "delegate", name: "Delegate" }, { id: "author", name: "Author" }],
		calendar_event_ids: request.body.data.calendar_event_ids,
		cancel_url: null,
		reschedule_url: null,
		source: "mcp",
	} });
	assert.deepEqual([...request.body.data.calendar_event_ids].sort(), rows.map((row) => row.id).sort());
});

test("without answers, notes or a guest time zone the payload falls back to the event's zone and lists no questions", async (t) => {
	const { as, posted } = await setup(t);
	const call = as("delegate");
	const { eventId, slots } = await openEvent(call, { questions });
	const booked = await call("book_booking_slot", { eventId, startsAt: slots[0].startsAt, guestName: "Guest", guestEmail: "guest@example.net", answers: { wa: "+62 812-3456-7890" } });
	assert.equal(booked.isError, false, JSON.stringify(booked.data));
	assert.deepEqual(posted[0].body.data.questions_and_answers, [{ question: "WA number", answer: "+62 812-3456-7890" }]);
	assert.equal(posted[0].body.data.timezone, "UTC");
	assert.deepEqual(posted[0].body.data.invitee, { name: "Guest", email: "guest@example.net", timezone: "UTC" });
	assert.deepEqual(posted[0].body.data.guests, []);

	const plain = await openEvent(call, { name: "Plain", slug: "plain" });
	await call("book_booking_slot", { eventId: plain.eventId, startsAt: plain.slots[2].startsAt, guestName: "Guest", guestEmail: "guest@example.net" });
	assert.deepEqual(posted[1].body.data.questions_and_answers, []);
});

test("a public booking sends booking.created to the owner's webhook only and writes the answers into the meeting", async (t) => {
	const { as, posted, sqlite } = await setup(t);
	const { eventId, slots } = await openEvent(as("delegate"), { questions });

	const response = await bookPublic(eventId, slots[0], { answers: { why: "Because", wa: "0812 3456 7890", ghost: "ignored" }, timeZone: "Europe/Paris" });
	assert.equal(response.status, 200);

	assert.deepEqual(posted.map((request) => request.url), ["https://hr.example.com/in"]);
	const { data } = posted[0].body;
	assert.equal(data.source, "public_page");
	assert.equal(data.timezone, "Europe/Paris");
	assert.deepEqual(data.invitee, { name: "Guest", email: "guest@example.net", timezone: "Europe/Paris" });
	assert.deepEqual(data.guests, ["boss@example.net"]);
	assert.deepEqual(data.questions_and_answers, [{ question: "WA number", answer: "0812 3456 7890" }, { question: "Why", answer: "Because" }, { question: "Notes", answer: "Hello" }]);
	assert.deepEqual(data.owner, { id: "delegate", email: "delegate@example.com", name: "Delegate" });
	assert.deepEqual(calendarRows(sqlite).map((row) => row.description), ["Booked by Guest (guest@example.net)\n\nWA number: 0812 3456 7890\nWhy: Because\n\nHello"]);
	assert.deepEqual(data.calendar_event_ids, calendarRows(sqlite).map((row) => row.id));
});

test("an invalid guest time zone is ignored", async (t) => {
	const { as, posted } = await setup(t);
	const { eventId, slots } = await openEvent(as("delegate"));
	assert.equal((await bookPublic(eventId, slots[0], { timeZone: "Not/AZone" })).status, 200);
	assert.equal(posted[0].body.data.timezone, "UTC");
});

test("a booking on the admin's own event reaches the admin's webhook and not the other accounts'", async (t) => {
	const { as, posted } = await setup(t);
	const { eventId, slots } = await openEvent(as("admin"));

	assert.equal((await as("admin")("book_booking_slot", mcpBooking(eventId, slots[0]))).isError, false);

	assert.deepEqual(posted.map((request) => request.url), ["https://admin.example.com/in"]);
	assert.equal(posted[0].headers.Authorization, undefined);
});

test("a failed booking sends nothing", async (t) => {
	const { as, posted } = await setup(t);
	const call = as("delegate");
	const { eventId, slots } = await openEvent(call);
	assert.equal((await call("book_booking_slot", mcpBooking(eventId, slots[0]))).isError, false);
	assert.equal(posted.length, 1);

	const again = await call("book_booking_slot", mcpBooking(eventId, slots[0]));
	assert.equal(again.isError, true);
	const publicAgain = await bookPublic(eventId, slots[0]);
	assert.equal(publicAgain.status, 409);
	assert.equal(posted.length, 1);
});

test("a webhook failure never changes a booking response", async (t) => {
	const { as, posted, errors, sqlite } = await setup(t);
	const call = as("delegate");
	const mcp = await openEvent(call);
	const pub = await openEvent(call, { name: "Other call", slug: "other-call" });
	// The owner lookup fails: notifyBookingCreated cannot read the owner and hosts.
	sqlite.exec("ALTER TABLE users RENAME COLUMN email TO email_gone");

	const booked = await call("book_booking_slot", mcpBooking(mcp.eventId, mcp.slots[0]));
	assert.equal(booked.isError, false, JSON.stringify(booked.data));
	assert.equal(booked.data.booked, true);
	const response = await bookPublic(pub.eventId, pub.slots[2]);
	assert.equal(response.status, 200);
	assert.equal((await response.json()).booked, true);
	assert.equal(posted.length, 0);
	assert.equal(errors.filter((args) => String(args[0]).includes("booking.created")).length, 2);
});

test("a webhook delivery lookup failure never changes a booking response", async (t) => {
	const { as, errors, sqlite } = await setup(t);
	const call = as("delegate");
	const mcp = await openEvent(call);
	sqlite.exec("DROP TABLE webhook_deliveries; DROP TABLE webhooks;");

	const booked = await call("book_booking_slot", mcpBooking(mcp.eventId, mcp.slots[0]));
	assert.equal(booked.isError, false, JSON.stringify(booked.data));
	assert.equal(booked.data.booked, true);
	assert.ok(errors.length >= 1);
});

test("the question list is validated: at most 10, known types, unique well-formed ids, labelled", () => {
	const base = { name: "Intro", durationMinutes: 30, weekdays: [1], timeRanges: [{ startTime: "09:00", endTime: "17:00" }], timeZone: "UTC", enabled: true };
	const question = (index) => ({ id: `q${index}`, label: `Question ${index}`, type: "short_text", required: false });
	assert.deepEqual(app.parseBookingEventInput(base).questions, []);
	assert.equal(app.parseBookingEventInput({ ...base, questions: Array.from({ length: 10 }, (_, index) => question(index)) }).questions.length, 10);
	for (const [label, bad] of [
		["eleven", Array.from({ length: 11 }, (_, index) => question(index))],
		["bad type", [{ ...question(1), type: "email" }]],
		["duplicate ids", [question(1), question(1)]],
		["bad id", [{ ...question(1), id: "Bad Id" }]],
		["empty label", [{ ...question(1), label: "   " }]],
		["long label", [{ ...question(1), label: "x".repeat(201) }]],
		["required not boolean", [{ ...question(1), required: "yes" }]],
		["not an array", "wa"],
	]) assert.equal(app.parseBookingEventInput({ ...base, questions: bad }), null, label);
	const generated = app.parseBookingEventInput({ ...base, questions: [{ label: "  Phone  ", type: "phone" }] }).questions;
	assert.match(generated[0].id, /^[a-z0-9_-]{1,40}$/);
	assert.deepEqual({ ...generated[0], id: "x" }, { id: "x", label: "Phone", type: "phone", required: false });
});

test("old rows read as no questions and bad stored JSON never breaks the event", async (t) => {
	const { as, sqlite } = await setup(t);
	sqlite.exec(`INSERT INTO booking_events (id, user_id, name, slug, duration_minutes, created_at, updated_at) VALUES ('old', 'delegate', 'Old', 'old', 30, 1, 1)`);
	assert.equal(sqlite.prepare("SELECT questions FROM booking_events WHERE id = 'old'").get().questions, "[]");
	assert.deepEqual(app.parseBookingQuestions("[]"), []);
	assert.deepEqual(app.parseBookingQuestions("not json"), []);
	assert.deepEqual(app.parseBookingQuestions('{"a":1}'), []);
	const listed = await as("delegate")("list_booking_events");
	assert.deepEqual(listed.data.events.map((event) => event.questions), [[]]);
});

test("the MCP tools store questions, update replaces them only when given, and a bad list is refused", async (t) => {
	const { as } = await setup(t);
	const call = as("delegate");
	const created = await call("create_booking_event", { ...intro, questions: [{ label: "Phone", type: "phone", required: true }] });
	assert.equal(created.isError, false, JSON.stringify(created.data));
	assert.equal(created.data.event.questions.length, 1);
	assert.equal(created.data.event.questions[0].required, true);
	const kept = await call("update_booking_event", { eventId: created.data.event.id, name: "Renamed" });
	assert.deepEqual(kept.data.event.questions, created.data.event.questions);
	const replaced = await call("update_booking_event", { eventId: created.data.event.id, questions: [{ id: "a", label: "A", type: "short_text" }, { id: "b", label: "B", type: "long_text" }] });
	assert.deepEqual(replaced.data.event.questions.map((question) => question.id), ["a", "b"]);
	const duplicate = await call("update_booking_event", { eventId: created.data.event.id, questions: [{ id: "a", label: "A", type: "short_text" }, { id: "a", label: "B", type: "short_text" }] });
	assert.equal(duplicate.isError, true);
	assert.deepEqual((await call("list_booking_events")).data.events[0].questions.map((question) => question.id), ["a", "b"]);
	assert.equal((await call("update_booking_event", { eventId: created.data.event.id, questions: [] })).data.event.questions.length, 0);
	const tooMany = await call("create_booking_event", { ...intro, slug: "many", questions: Array.from({ length: 11 }, (_, index) => ({ id: `q${index}`, label: "Q", type: "short_text" })) });
	assert.equal(tooMany.isError, true);
});

test("bad or missing answers refuse the booking and add nothing", async (t) => {
	const { as, posted, sqlite } = await setup(t);
	const call = as("delegate");
	const { eventId, slots } = await openEvent(call, { questions });

	for (const [label, answers, message] of [
		["required missing", {}, "Answer the required questions."],
		["required blank", { wa: "   " }, "Answer the required questions."],
		["bad phone characters", { wa: "call me" }, /phone number/],
		["too few digits", { wa: "+62 12" }, /phone number/],
		["phone too long", { wa: `+${"1".repeat(32)}` }, /Shorten/],
		["short text too long", { wa: "+62 812 3456", nick: "x".repeat(501) }, /Shorten/],
		["answer not text", { wa: 6281234567890 }, "Check your answers."],
	]) {
		const response = await bookPublic(eventId, slots[0], { answers });
		assert.equal(response.status, 400, label);
		const { error } = await response.json();
		if (typeof message === "string") assert.equal(error, message, label); else assert.match(error, message, label);
		const viaMcp = await call("book_booking_slot", { ...mcpBooking(eventId, slots[0]), answers: answers.wa === 6281234567890 ? { wa: "+62 812" } : answers });
		if (answers.wa !== 6281234567890) assert.equal(viaMcp.isError, true, label);
	}
	assert.equal(calendarRows(sqlite).length, 0);
	assert.equal(posted.length, 0);
});

test("the REST create and update routes store the questions and the public page returns them", async (t) => {
	const { sqlite } = await setup(t);
	globalThis.testUser = { id: "delegate", email: "delegate@example.com", name: "Delegate", role: "user", calendarEnabled: true };
	const form = { name: "Intro", slug: "intro", description: "", color: "#2563eb", hostIds: ["delegate"], durationMinutes: 30, location: "", weekdays: [1, 2, 3], timeRanges: [{ startTime: "09:00", endTime: "17:00" }], timeZone: "UTC", enabled: true };
	const call = (path, method, body) => (method === "POST" ? app.bookingRoute.POST : app.bookingItemRoute.PATCH)(api(path, method, body), { params: Promise.resolve({ eventId: path.split("/").pop() }) });

	const created = await call("/api/booking", "POST", { ...form, questions });
	assert.equal(created.status, 200);
	const { event } = await created.json();
	assert.deepEqual(JSON.parse(sqlite.prepare("SELECT questions FROM booking_events WHERE id = ?").get(event.id).questions), questions.map((question) => ({ required: false, ...question })));

	const bad = await call(`/api/booking/${event.id}`, "PATCH", { ...form, questions: [{ id: "a", label: "A", type: "email" }] });
	assert.equal(bad.status, 400);
	const updated = await call(`/api/booking/${event.id}`, "PATCH", { ...form, questions: [{ id: "only", label: "Only", type: "long_text", required: true }] });
	assert.equal(updated.status, 200);

	const pub = await app.publicBooking.GET(new Request(`http://localhost/api/public/booking/${event.id}`), { params: Promise.resolve({ eventId: event.id }) });
	assert.deepEqual((await pub.json()).event.questions, [{ id: "only", label: "Only", type: "long_text", required: true }]);
});

const api = (path, method = "GET", body) => new Request(`http://localhost${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
const withId = (id) => ({ params: Promise.resolve({ id }) });
const asUser = (id) => { globalThis.testUser = { id, email: `${id}@example.com`, role: "user", isPrimaryAdmin: false, disabled: false }; };

test("a regular user creates and lists their own webhooks and never sees the token or other accounts' hooks", async (t) => {
	const { sqlite } = await setup(t);
	asUser("delegate");

	const created = await app.webhooksRoute.POST(api("/api/webhooks", "POST", { url: "https://new.example.com/in", events: ["booking.created", "message.inbound"], authToken: "  new-token  " }));
	assert.equal(created.status, 200);
	const { id } = await created.json();
	assert.equal(sqlite.prepare("SELECT user_id, auth_token FROM webhooks WHERE id = ?").get(id).auth_token, "new-token");
	assert.equal(sqlite.prepare("SELECT user_id FROM webhooks WHERE id = ?").get(id).user_id, "delegate");

	const listText = await (await app.webhooksRoute.GET(api("/api/webhooks"))).text();
	const list = JSON.parse(listText);
	assert.deepEqual(list.webhooks.map((hook) => hook.id).sort(), ["hook-hr", id].sort());
	assert.deepEqual(list.webhooks.map((hook) => hook.hasAuthToken).sort(), [true, true]);
	assert.ok(list.webhooks.every((hook) => !("authToken" in hook)));
	assert.ok(!listText.includes("new-token") && !listText.includes(HR_TOKEN));

	const itemText = await (await app.webhookRoute.GET(api(`/api/webhooks/${id}`), withId(id))).text();
	assert.equal(JSON.parse(itemText).webhook.hasAuthToken, true);
	assert.ok(!itemText.includes("new-token"));

	assert.equal((await app.webhooksRoute.POST(api("/api/webhooks", "POST", { url: "https://x.example.com/in", events: ["booking.created"], authToken: "has space" }))).status, 400);
	globalThis.denyStepUp = true;
	assert.equal((await app.webhooksRoute.POST(api("/api/webhooks", "POST", { url: "https://y.example.com/in", events: ["booking.created"] }))).status, 401);
});

test("a regular user cannot read, change, test or delete another account's webhook", async (t) => {
	const { sqlite, posted } = await setup(t);
	asUser("delegate");

	for (const [label, response] of [
		["get", await app.webhookRoute.GET(api("/api/webhooks/hook-admin"), withId("hook-admin"))],
		["patch", await app.webhookRoute.PATCH(api("/api/webhooks/hook-admin", "PATCH", { enabled: false }), withId("hook-admin"))],
		["delete", await app.webhookRoute.DELETE(api("/api/webhooks/hook-admin", "DELETE"), withId("hook-admin"))],
		["test", await app.webhookTestRoute.POST(api("/api/webhooks/hook-admin/test", "POST"), withId("hook-admin"))],
		["deliveries", await app.webhookDeliveriesRoute.GET(api("/api/webhooks/hook-admin/deliveries"), withId("hook-admin"))],
	]) assert.equal(response.status, 404, label);

	assert.deepEqual({ ...sqlite.prepare("SELECT enabled, auth_token FROM webhooks WHERE id = 'hook-admin'").get() }, { enabled: 1, auth_token: null });
	assert.equal(posted.length, 0);
});

test("setting, clearing and using a bearer token on one's own webhook needs no step-up and rides every delivery", async (t) => {
	const { sqlite, posted } = await setup(t);
	asUser("delegate");
	globalThis.denyStepUp = true;

	const set = await app.webhookRoute.PATCH(api("/api/webhooks/hook-hr", "PATCH", { authToken: "rotated" }), withId("hook-hr"));
	assert.equal(set.status, 200);
	assert.equal(sqlite.prepare("SELECT auth_token FROM webhooks WHERE id = 'hook-hr'").get().auth_token, "rotated");
	assert.equal((await app.webhookTestRoute.POST(api("/api/webhooks/hook-hr/test", "POST"), withId("hook-hr"))).status, 200);
	assert.equal(posted[0].headers.Authorization, "Bearer rotated");

	const cleared = await app.webhookRoute.PATCH(api("/api/webhooks/hook-hr", "PATCH", { authToken: null }), withId("hook-hr"));
	assert.equal(cleared.status, 200);
	assert.equal(sqlite.prepare("SELECT auth_token FROM webhooks WHERE id = 'hook-hr'").get().auth_token, null);
	assert.equal((await (await app.webhookRoute.GET(api("/api/webhooks/hook-hr"), withId("hook-hr"))).json()).webhook.hasAuthToken, false);
	await app.webhookTestRoute.POST(api("/api/webhooks/hook-hr/test", "POST"), withId("hook-hr"));
	assert.equal(posted[1].headers.Authorization, undefined);
});
