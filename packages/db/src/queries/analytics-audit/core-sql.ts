/** Audit SQL fragments for the core Postgres store. */
import { sql } from "drizzle-orm";
import {
	booleanValue,
	dateTime,
	jsonRead,
	likeText,
	unixTime,
} from "../../core-store/pg-sql";
import { auditMetadataRefs } from "../../schema-pg/tables/platform";
import type { AuditSql } from "./store-sql";

export const coreAuditSql: AuditSql = {
	auditMetadataRefs,
	text: (column, path) => jsonRead(column, path),
	value: (column, path) => jsonRead(column, path, "json"),
	isTrue: (column, path) =>
		sql`${jsonRead(column, path, "boolean")} = ${booleanValue(true)}`,
	epochSeconds: (column) => unixTime(column),
	windowTime: (seconds) => dateTime(sql`${seconds}`),
	like: (column, pattern) => likeText(column, pattern),
	// The core table does not yet generate trace_id.
	traceIs: (events, traceId) =>
		sql`${jsonRead(events.metadata, ["traceId"])} = ${traceId}`,
};
