import { resolveDispatcherHealthSettings } from "@tedix/api-contract/schemas/dispatcher-health";
import { eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { runnerPolicyRevisions } from "../../schema-pg/runner-policy";
import { organizations as d1Organizations } from "../../schema/organizations";

/** `metadata.schema` of the "dispatcher stalled" attention item. */
export const DISPATCHER_HEALTH_SCHEMA = "tedix.dispatcher-health.v1";

export async function getDispatcherHealthSettings(
	db: DbQueryClient,
	orgId: string,
	options?: { includeRoutingRevision: boolean },
) {
	const organizations = coreTable(db, d1Organizations);
	const revisions = runnerPolicyRevisions;
	const routingRevision =
		options?.includeRoutingRevision && coreStore(db) === "postgres"
			? sql<number>`(
				select ${revisions.revision} from ${revisions}
				where ${revisions.organizationId} = ${orgId}
				order by ${revisions.revision} desc limit 1
			)`
			: sql<number>`0`;
	const [row] = await db
		.select({ metadata: organizations.metadata, routingRevision })
		.from(organizations)
		.where(eq(organizations.id, orgId))
		.limit(1);
	return {
		...resolveDispatcherHealthSettings(row?.metadata?.dispatcherHealth),
		currentRoutingRevision: row?.routingRevision ?? 0,
	};
}
