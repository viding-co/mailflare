import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Adding a domain records the signed-in user as its owner, so a mailbox manager's
// domain list must include their own id as well as their creator's.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-domain-list-owners-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

const outfile = join(outDir, "utils.mjs");
await build({
	entryPoints: [join(root, "src/lib/domains/utils.ts")],
	outfile,
	bundle: true,
	format: "esm",
	platform: "neutral",
	logLevel: "silent",
});
const { domainListOwnerIds } = await import(pathToFileURL(outfile).href);

test("a mailbox manager sees their own domains and their creator's", () => {
	assert.deepEqual(
		domainListOwnerIds({ id: "usr_manager", canManageMailboxes: true, createdByUserId: "usr_creator" }),
		["usr_manager", "usr_creator"],
	);
});

test("an account without mailbox management sees only its own domains", () => {
	assert.deepEqual(
		domainListOwnerIds({ id: "usr_member", canManageMailboxes: false, createdByUserId: "usr_creator" }),
		["usr_member"],
	);
});

test("an admin who only manages accounts sees the creator's domains, or could not create any", () => {
	const user = { id: "usr_admin", role: "admin", canManageMailboxes: false, canManageUsers: true, createdByUserId: "usr_creator" };
	assert.deepEqual(domainListOwnerIds(user), ["usr_admin", "usr_creator"]);
	// The permission may still be set after a demotion to a plain user.
	assert.deepEqual(domainListOwnerIds({ ...user, role: "user" }), ["usr_admin"]);
	assert.deepEqual(domainListOwnerIds({ ...user, canManageUsers: false }), ["usr_admin"]);
});

test("an account nobody created sees only its own domains", () => {
	assert.deepEqual(domainListOwnerIds({ id: "usr_admin", canManageMailboxes: true, createdByUserId: null }), ["usr_admin"]);
});
