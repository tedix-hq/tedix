/**
 * Rows of the unread copy of Postgres Home pages that some personal stores
 * still hold. The owner approved deleting exactly these on Work 1a1807c8.
 */
export type HomePageCopyRow = {
	kind: string;
	page_key: string;
	position: number;
	payload: string;
};

/** Every copied row in this store; null without the table. */
export function readHomePageCopies(sql: SqlStorage): HomePageCopyRow[] | null {
	if (
		!sql
			.exec(
				"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'personal_home_pages'",
			)
			.toArray().length
	)
		return null;
	return sql
		.exec<HomePageCopyRow>(
			`SELECT kind, page_key, position, payload FROM personal_home_pages
			ORDER BY kind, page_key, position`,
		)
		.toArray();
}

/** Drops the table, or nothing when a row differs from the saved backup. */
export function dropHomePageCopies(
	storage: DurableObjectStorage,
	saved: HomePageCopyRow[],
): number {
	return storage.transactionSync(() => {
		const found = readHomePageCopies(storage.sql);
		if (!found) return 0;
		const values = (rows: HomePageCopyRow[]) =>
			JSON.stringify(
				rows.map((row) => [row.kind, row.page_key, row.position, row.payload]),
			);
		if (values(found) !== values(saved))
			throw new Error("Home page copies changed since the backup");
		storage.sql.exec("DROP TABLE personal_home_pages");
		return found.length;
	});
}
