/** Audit SQL fragments for one SQLite log partition. */
import { type SQLWrapper, sql } from "drizzle-orm";
import { auditMetadataRefs } from "../../schema/audit-metadata-refs";
import type { AuditSql } from "./store-sql";

/** Literal paths retain expression-index matching; callers pass constant segments. */
function read(column: SQLWrapper, path: readonly string[]) {
	return sql`json_extract(${column}, ${sql.raw(`'$.${path.join(".")}'`)})`;
}

export const partitionAuditSql: AuditSql = {
	auditMetadataRefs,
	text: read,
	value: read,
	isTrue: (column, path) => sql`${read(column, path)} = 1`,
	epochSeconds: (column) => sql`${column}`,
	windowTime: (seconds) => sql`${seconds}`,
	like: (column, pattern) => sql`${column} LIKE ${pattern}`,
	traceIs: (events, traceId) => sql`${events.traceId} = ${traceId}`,
};
