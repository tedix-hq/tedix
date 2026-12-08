import type { PersonalHomeRows } from "@tedix/db/queries/durable-sqlite/personal-home-rpc";

/** Replace exactly one canonical page, including an empty page after removal. */
export function refreshPersonalHomePage<Kind extends keyof PersonalHomeRows>(
	storage: DurableObjectStorage,
	kind: Kind,
	key: string,
	rows: PersonalHomeRows[Kind],
): PersonalHomeRows[Kind] {
	const sql = storage.sql;
	return storage.transactionSync(() => {
		sql.exec(`CREATE TABLE IF NOT EXISTS personal_home_pages (
			kind TEXT NOT NULL,
			page_key TEXT NOT NULL,
			position INTEGER NOT NULL,
			payload TEXT NOT NULL,
			PRIMARY KEY (kind, page_key, position)
		)`);
		sql.exec(
			"DELETE FROM personal_home_pages WHERE kind = ? AND page_key = ?",
			kind,
			key,
		);
		for (const [position, row] of rows.entries()) {
			sql.exec(
				"INSERT INTO personal_home_pages VALUES (?, ?, ?, ?)",
				kind,
				key,
				position,
				JSON.stringify(row),
			);
		}
		return sql
			.exec<{ payload: string }>(
				`SELECT payload FROM personal_home_pages
				WHERE kind = ? AND page_key = ? ORDER BY position`,
				kind,
				key,
			)
			.toArray()
			.map(({ payload }) => JSON.parse(payload)) as PersonalHomeRows[Kind];
	});
}
