import { tableNames } from "@tedix/api-contract/utils/billing-read-counts";

/**
 * Tables that held a second copy of what Postgres owns. No code reads or
 * writes them since 25 December 2026. Children come before the tables they
 * reference.
 */
const COPY_TABLES = [
	"pending_mirrors",
	"responses",
	"interactions",
	"agent_sessions",
	"attempt_leases",
	"attempt_receipts",
	"resource_reservations",
	"tedi_approval_proposals",
	"work_approval_receipts",
	"work_record_comments",
	"work_record_relations",
	"work_record_restores",
	"work_record_sources",
	"work_record_wakes",
	"work_records",
	"workstation_lease_payloads",
] as const;

export type CopyCounts = Record<string, number>;

/** Rows per copied table this store still has. */
export function countCopies(sql: SqlStorage): CopyCounts {
	const present = new Set(tableNames(sql));
	return Object.fromEntries(
		COPY_TABLES.filter((name) => present.has(name)).map((name) => [
			name,
			sql
				.exec<{ total: number }>(`SELECT count(*) AS total FROM "${name}"`)
				.one().total,
		]),
	);
}

/** Drops the copied tables, or nothing when any count differs from the backup's. */
export function dropCopies(
	storage: DurableObjectStorage,
	expected: CopyCounts,
): number {
	return storage.transactionSync(() => {
		const found = countCopies(storage.sql);
		const names = Object.keys(found);
		if (
			names.length !== Object.keys(expected).length ||
			names.some((name) => found[name] !== expected[name])
		)
			throw new Error("Copied tables changed since the backup");
		for (const name of names) storage.sql.exec(`DROP TABLE "${name}"`);
		return names.length;
	});
}
