import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

// The real get_attachment handler runs against a recording MCP server, the real schema and an in-memory bucket.
const { app, newDatabase } = await loadApp("mcp-get-attachment", `export { createMailflareMcpHandler } from "./src/lib/mcp/server.ts";`, { mocks: {
	"@modelcontextprotocol/server": `
		export class McpServer { constructor() { this.tools = new Map(); } registerTool(name, config, handler) { this.tools.set(name, handler); } }
		export const createMcpHandler = (factory) => factory();
	`,
	"@/lib/agent/tools": `export const EMAIL_TOOL_NAMES = []; export const emailToolDescriptions = { edit_draft: "" }; export const emailToolSchemas = { edit_draft: { shape: {} } }; export const runEmailTool = () => { throw new Error("not under test"); };`,
	"@/lib/agent/edit-draft": `export const editAgentDraft = () => { throw new Error("not under test"); };`,
	"@/lib/agent/approvals/utils": `export const requestAgentSend = () => { throw new Error("not under test"); }; export const getAgentSendRequest = () => { throw new Error("not under test"); }; export const confirmAgentSend = () => { throw new Error("not under test"); };`,
	"@/lib/calendar/tools": `export const CALENDAR_TOOL_NAMES = []; export const calendarToolDescriptions = {}; export const calendarToolSchemas = {}; export const calendarToolScope = () => "mcp:calendar-read"; export const runCalendarTool = () => { throw new Error("not under test"); };`,
	"./admin-tools": `export const registerAdminMcpTools = () => {};`,
} });

const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80]);

const seed = `${sharedMailboxSeed("read_only")}
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, created_at) VALUES
		('m-team', 'admin', 'mb-team', 'inbound', 'vendor@example.net', 'team@example.com', 'Invoice', 1),
		('m-admin', 'admin', 'mb-admin', 'inbound', 'vendor@example.net', 'admin@example.com', 'Private', 1);
	INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES
		('att-pdf', 'm-team', 'invoice.pdf', 'application/pdf', ${bytes.length}, 'attachment', 'r2-pdf', 1),
		('att-exe', 'm-team', 'setup.exe', 'application/x-msdownload', ${bytes.length}, 'attachment', 'r2-exe', 1),
		('att-big', 'm-team', 'scan.pdf', 'application/pdf', 10000001, 'attachment', 'r2-big', 1),
		('att-private', 'm-admin', 'private.pdf', 'application/pdf', ${bytes.length}, 'attachment', 'r2-private', 1);
`;

async function call(t, user, args) {
	const { env } = await newDatabase(t, seed);
	const cancelled = [];
	const BUCKET = {
		get: async (key) => ({
			body: { cancel: async () => { cancelled.push(key); } },
			arrayBuffer: async () => bytes.slice().buffer,
		}),
	};
	const server = app.createMailflareMcpHandler({ ...env, BUCKET }, { keyId: "key", user: { id: user, email: `${user}@example.com`, role: "user" }, scopes: ["mcp:read"], mailboxIds: ["mb-team"] }, "http://localhost", "");
	const result = await server.tools.get("get_attachment")({ mailboxId: "mb-team", ...args });
	return { result, data: JSON.parse(result.content[0].text), cancelled };
}

test("a key returns the attachment bytes of an email in its mailbox", async (t) => {
	const { result, data } = await call(t, "delegate", { emailId: "m-team", attachmentId: "att-pdf" });
	assert.equal(result.isError, false, JSON.stringify(data));
	assert.equal(data.filename, "invoice.pdf");
	assert.equal(data.contentTrust, "untrusted_third_party_content");
	const { resource } = result.content[1];
	assert.equal(resource.mimeType, "application/pdf");
	assert.equal(resource.uri, "http://localhost/api/messages/m-team/attachments/att-pdf");
	assert.deepEqual(new Uint8Array(Buffer.from(resource.blob, "base64")), bytes);
});

test("an email outside the key's mailboxes is not found, even when the user can read it", async (t) => {
	const { result, data } = await call(t, "admin", { emailId: "m-admin", attachmentId: "att-private" });
	assert.equal(result.isError, true);
	assert.equal(data.error, "Attachment not found");
	assert.equal(result.content.length, 1);
});

test("a flagged file is refused with the reasons until the call acknowledges the risk", async (t) => {
	const refused = await call(t, "delegate", { emailId: "m-team", attachmentId: "att-exe" });
	assert.equal(refused.result.isError, true);
	assert.notEqual(refused.data.risk.level, "ok");
	assert.ok(refused.data.risk.reasons.length > 0);
	assert.equal(refused.result.content.length, 1);
	assert.deepEqual(refused.cancelled, ["r2-exe"]);

	const acknowledged = await call(t, "delegate", { emailId: "m-team", attachmentId: "att-exe", acknowledgeRisk: true });
	assert.equal(acknowledged.result.isError, false, JSON.stringify(acknowledged.data));
	assert.deepEqual(new Uint8Array(Buffer.from(acknowledged.result.content[1].resource.blob, "base64")), bytes);
});

test("a file over 10 MB is refused without reading it", async (t) => {
	const { result, data, cancelled } = await call(t, "delegate", { emailId: "m-team", attachmentId: "att-big" });
	assert.equal(result.isError, true);
	assert.match(data.error, /larger than 10 MB/);
	assert.equal(data.size, 10_000_001);
	assert.equal(result.content.length, 1);
	assert.deepEqual(cancelled, ["r2-big"]);
});
