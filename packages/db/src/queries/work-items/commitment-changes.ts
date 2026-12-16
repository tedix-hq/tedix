import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { coreStore } from "../../core-store/dialect";

/** Byte order on both stores; SQLite has no "C" collation and Postgres no BINARY. */
export function binary(db: object, value: SQLWrapper): SQL {
	return coreStore(db) === "postgres"
		? sql`(${value}) COLLATE "C"`
		: sql`(${value}) COLLATE BINARY`;
}

/** SQLite index hints; Postgres has no INDEXED BY and plans on its own statistics. */
export function indexedBy(db: object, index: string): SQL {
	return coreStore(db) === "postgres"
		? sql``
		: sql` INDEXED BY ${sql.identifier(index)}`;
}

/** ISO-8601 text two days after a stored ISO-8601 timestamp, read as UTC on both stores. */
export function twoDaysAfter(db: object, value: SQLWrapper): SQL {
	return coreStore(db) === "postgres"
		? sql`to_char((${value})::timestamp + interval '2 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
		: sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${value}, '+2 days')`;
}

export interface CommitmentChange {
	key: string;
	orgId: string;
	tediId: string;
	slug: string;
	kind: "work" | "approval" | "interaction" | "factory_run" | "memory";
	objectId: string;
	state: string;
	changedAt: string;
}
