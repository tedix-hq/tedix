import { sql, type SQLWrapper } from "drizzle-orm";
import { coreStore, jsonRead, pgTextArray } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";

export const FILING_SURFACE = "request_filing";

/** Literal paths keep both stores' expression and partial indexes usable. */
export function ledgerOwner(db: DbQueryClient, metadata: SQLWrapper) {
	return coreStore(db) === "postgres"
		? sql`(${metadata} #>> '{ledgerOwnerId}')`
		: jsonRead(db, metadata, ["ledgerOwnerId"]);
}
export function metadataFlag(
	db: DbQueryClient,
	metadata: SQLWrapper,
	key: "pending" | "actionable" | "autoCreated",
) {
	return coreStore(db) === "postgres"
		? sql`${metadata} #> ${pgTextArray([key])}::text[] = 'true'::jsonb`
		: sql`${jsonRead(db, metadata, [key])} = 1`;
}
