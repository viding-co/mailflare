import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { assignUids, createTables } from "./uids.ts";

test("numbers survive, never repeat and stay per folder", () => {
	const db = new DatabaseSync(":memory:");
	const sql = { exec: (query: string, ...bindings: (string | number)[]) => db.prepare(query).all(...bindings) as Record<string, unknown>[] };
	createTables(sql);
	const assign = (folder: string, ...keys: string[]) => assignUids(sql, { folder, keys });

	const first = assign("in", "a", "b", "c");
	assert.deepEqual([first.uids, first.uidNext], [[1, 2, 3], 4]);
	// The newest message leaves: its number must not go to the next one.
	assert.deepEqual(assign("in", "a", "b").uidNext, 4);
	const later = assign("in", "a", "b", "d");
	assert.deepEqual([later.uids, later.uidNext, later.uidValidity], [[1, 2, 4], 5, first.uidValidity]);
	// A message that comes back is new to mail apps.
	assert.deepEqual(assign("in", "a", "b", "c", "d").uids, [1, 2, 5, 4]);
	assert.deepEqual(assign("sent", "a").uids, [1]);
	assert.deepEqual(assign("in").uids, []);
	assert.equal(assign("in", "e").uids[0], 6);
});
