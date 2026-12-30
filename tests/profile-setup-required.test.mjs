import assert from "node:assert/strict";
import test from "node:test";
import { missingProfileFields } from "../src/lib/profile/setup.ts";

const account = (name, avatarKey = null) => missingProfileFields({ email: "izal@viding.test", name, avatarKey });

test("a new account must add a name and a picture", () => {
	assert.deepEqual(account("izal"), ["name", "avatar"]);
	assert.deepEqual(account(" izal ", "avatars/1"), ["name"]);
	assert.deepEqual(account("  ", "avatars/1"), ["name"]);
	assert.deepEqual(account("Faizal Rahman"), ["avatar"]);
});

test("a filled profile passes, also when the name is just the capitalised username", () => {
	assert.deepEqual(account("Faizal Rahman", "avatars/1"), []);
	assert.deepEqual(account("Izal", "avatars/1"), []);
});
