import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** Byte order, so cursor comparisons do not depend on the database locale. */
export function binary(value: SQLWrapper): SQL {
	return sql`(${value}) COLLATE "C"`;
}

/** ISO-8601 text two days after a stored ISO-8601 timestamp, read as UTC. */
export function twoDaysAfter(value: SQLWrapper): SQL {
	return sql`to_char((${value})::timestamp + interval '2 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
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
