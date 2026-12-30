/** The part of Durable Object SQL storage this needs. */
interface Sql {
	exec(query: string, ...bindings: (string | number)[]): Iterable<Record<string, unknown>>;
}

export interface UidRequest {
	folder: string;
	/** Every message now in the folder, oldest first. */
	keys: string[];
}

export function createTables(sql: Sql) {
	sql.exec("CREATE TABLE IF NOT EXISTS folders (id TEXT PRIMARY KEY, validity INTEGER NOT NULL, next INTEGER NOT NULL)");
	sql.exec("CREATE TABLE IF NOT EXISTS uids (folder TEXT NOT NULL, key TEXT NOT NULL, uid INTEGER NOT NULL, PRIMARY KEY (folder, key)) WITHOUT ROWID");
}

/**
 * Permanent IMAP message numbers. A known key keeps its number, a new one gets the next, and a number is
 * never given out twice: mail apps file their copy under it, so reuse would show them the wrong message.
 */
export function assignUids(sql: Sql, { folder, keys }: UidRequest) {
	sql.exec("INSERT OR IGNORE INTO folders (id, validity, next) VALUES (?, ?, 1)", folder, Math.floor(Date.now() / 1000));
	const [row] = [...sql.exec("SELECT validity, next FROM folders WHERE id = ?", folder)];
	const known = new Map([...sql.exec("SELECT key, uid FROM uids WHERE folder = ?", folder)].map((item) => [item.key as string, item.uid as number]));
	const first = row.next as number;
	let next = first;
	const uids = keys.map((key) => {
		let uid = known.get(key);
		if (uid === undefined) {
			uid = next++;
			sql.exec("INSERT INTO uids (folder, key, uid) VALUES (?, ?, ?)", folder, key, uid);
		}
		known.delete(key);
		return uid;
	});
	for (const key of known.keys()) sql.exec("DELETE FROM uids WHERE folder = ? AND key = ?", folder, key);
	if (next !== first) sql.exec("UPDATE folders SET next = ? WHERE id = ?", next, folder);
	return { uidValidity: row.validity as number, uidNext: next, uids };
}
