import { resolveDispatcherHealthSettings } from "@tedix/api-contract/schemas/dispatcher-health";
import { eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { organizations as d1Organizations } from "../../schema/organizations";

/** `metadata.schema` of the "dispatcher stalled" attention item. */
export const DISPATCHER_HEALTH_SCHEMA = "tedix.dispatcher-health.v1";

export async function getDispatcherHealthSettings(
	db: DbQueryClient,
	orgId: string,
) {
	const organizations = coreTable(db, d1Organizations);
	const [row] = await db
		.select({ metadata: organizations.metadata })
		.from(organizations)
		.where(eq(organizations.id, orgId))
		.limit(1);
	return resolveDispatcherHealthSettings(row?.metadata?.dispatcherHealth);
}
