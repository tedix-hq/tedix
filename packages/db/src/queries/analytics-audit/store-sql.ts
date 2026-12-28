/** The audit SQL that differs between the core store and a log partition. */
import type { SQL, SQLWrapper } from "drizzle-orm";
import { isLogPartition } from "../../log-stores";
import type { auditMetadataRefs } from "../../schema/audit-metadata-refs";
import type { auditMetadataRefs as coreAuditMetadataRefs } from "../../schema-pg/tables/platform";
import { coreAuditSql } from "./core-sql";
import { partitionAuditSql } from "./partition-sql";

export interface AuditSql {
	auditMetadataRefs: typeof auditMetadataRefs | typeof coreAuditMetadataRefs;
	/** A JSON path as text. */
	text(column: SQLWrapper, path: readonly string[]): SQL;
	/** A JSON path keeping its JSON number type. */
	value(column: SQLWrapper, path: readonly string[]): SQL;
	isTrue(column: SQLWrapper, path: readonly string[]): SQL;
	epochSeconds(column: SQLWrapper): SQL;
	/** A window bound comparable with the audit timestamp column. */
	windowTime(seconds: number): SQL;
	/** Match a lower-case LIKE pattern. */
	like(column: SQLWrapper, pattern: string): SQL;
	traceIs(
		events: { metadata: SQLWrapper; traceId: SQLWrapper },
		traceId: string,
	): SQL;
}

export function auditSqlFor(db: object): AuditSql {
	return isLogPartition(db) ? partitionAuditSql : coreAuditSql;
}
