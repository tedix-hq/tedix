import { sql } from "drizzle-orm";
import { workItems } from "../../schema-pg/tables/work";

export const CONNECTION_ACCESS_HOLDER_PREFIX = "connection-access:";

/** A holder keeps the decision linked to Work; it is not itself a proposal. */
export function excludeConnectionAccessHolders() {
	return sql`${workItems.sourceIntentId} IS DISTINCT FROM (${CONNECTION_ACCESS_HOLDER_PREFIX} || ${workItems.id})`;
}
