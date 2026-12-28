import { organizations } from "../../schema-pg/tables/access";
import { resolveDispatcherHealthSettings } from "@tedix/api-contract/schemas/dispatcher-health";
import { eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { runnerPolicyRevisions } from "../../schema-pg/tables/runner-policy";

/** `metadata.schema` of the "dispatcher stalled" attention item. */
export const DISPATCHER_HEALTH_SCHEMA = "tedix.dispatcher-health.v1";

export async function getDispatcherHealthSettings(
	db: DbQueryClient,
	orgId: string,
	options?: { includeRoutingRevision: boolean },
) {
	const revisions = runnerPolicyRevisions;
	const routingRevision = options?.includeRoutingRevision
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
