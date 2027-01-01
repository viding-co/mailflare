import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { loadFixture } from "./helpers/fixtures.mjs";

const fixture = await loadFixture({
	name: "iphone-profile-route",
	entryPoint: "src/app/api/app-passwords/iphone-profile/route.ts",
	mocks: {
		"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
		"@/lib/cloudflare": "export function getEnv(){return globalThis.iphoneRoute.env}",
		"@/lib/api/auth": "export async function requireSessionUser(){return globalThis.iphoneRoute.user?{user:{id:'u1'},error:null}:{error:Response.json({},{status:401})}}",
	},
});
const { POST } = await fixture.import();
const realFetch = globalThis.fetch;
let sent;
after(() => {
	globalThis.fetch = realFetch;
	delete globalThis.iphoneRoute;
	fixture.dispose();
});
beforeEach(() => {
	sent = [];
	globalThis.iphoneRoute = { user: true, env: { ACTIVESYNC_URL: "https://sync.test", ACTIVESYNC_ACCOUNTS: "Me@one.test, two@one.test" } };
	globalThis.fetch = async (url, init) => { sent.push([url, String(init.body)]); return Response.json({ url: "https://sync.test/pasang/abc" }); };
});

const KEY = "abcdEFGH12345678";
const post = (body, headers = { "Sec-Fetch-Site": "same-origin" }) =>
	POST(new Request("https://mail.test/api/app-passwords/iphone-profile", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }));

test("returns the link for an allowed address and keeps the password out of it", async () => {
	const response = await post({ email: "ME@one.test", key: KEY });
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("cache-control"), "no-store");
	assert.deepEqual(await response.json(), { url: "https://sync.test/pasang/abc" });
	assert.deepEqual(sent, [["https://sync.test/pasang", `email=me%40one.test&password=${KEY}`]]);
});

test("sends no password for other addresses, bad keys, other sites or signed-out callers", async () => {
	assert.equal((await post({ email: "three@one.test", key: KEY })).status, 403);
	assert.equal((await post({ email: "me@one.test", key: "<string>" })).status, 400);
	assert.equal((await post({ email: "me@one.test", key: KEY }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
	globalThis.iphoneRoute.user = false;
	assert.equal((await post({ email: "me@one.test", key: KEY })).status, 401);
	globalThis.iphoneRoute = { user: true, env: { ACTIVESYNC_ACCOUNTS: "me@one.test" } };
	assert.equal((await post({ email: "me@one.test", key: KEY })).status, 403);
	assert.deepEqual(sent, []);
});

test("reports a refusal or an unreachable server as 502", async () => {
	globalThis.fetch = async () => new Response(null, { status: 401 });
	assert.equal((await post({ email: "me@one.test", key: KEY })).status, 502);
	globalThis.fetch = async () => { throw new TypeError("down"); };
	assert.equal((await post({ email: "me@one.test", key: KEY })).status, 502);
});
