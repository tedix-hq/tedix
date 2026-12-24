import { sql, type SQLWrapper } from "drizzle-orm";
import { pgTextArray } from "../../core-store/pg-sql";

export const FILING_SURFACE = "request_filing";

/** Literal paths keep the expression and partial indexes usable. */
export function ledgerOwner(metadata: SQLWrapper) {
	return sql`(${metadata} #>> '{ledgerOwnerId}')`;
}
export function metadataFlag(
	metadata: SQLWrapper,
	key: "pending" | "actionable" | "autoCreated",
) {
	return sql`${metadata} #> ${pgTextArray([key])}::text[] = 'true'::jsonb`;
}
