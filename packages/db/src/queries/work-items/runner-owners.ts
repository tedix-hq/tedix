import { and, asc, eq, gte } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { dispatcherHealthReports as d1DispatcherHealthReports } from "../../schema/dispatcher-health";
import { externalAgentPrincipals as d1ExternalAgentPrincipals } from "../../schema/external-agent-identity";
import type { WorkItem } from "../../schema/work-items";
import { canonicalWorkPartyOwner } from "../external-agent-identity/canonical-party";

/** A runner that has not reported for this long no longer says who runs the Work. */
const RUNNER_REPORT_WINDOW_MS = 7 * 86400000;

/**
 * The people whose own agents run this Work: the owner of its assigned agent,
 * or the accounts whose machines run its lane. Empty when a runner that is no
 * person's own agent may run it, or when that is not known.
 */
export async function workRunnerOwnerIds(
	db: DbQueryClient,
	item: Pick<WorkItem, "orgId" | "executorType" | "executorId">,
	now: string,
): Promise<string[]> {
	if (item.executorType !== "external_agent" || !item.executorId) return [];
	const owners = await workRunnerOwnerIdsByExecutor(
		db,
		item.orgId,
		[item.executorId],
		now,
	);
	return owners.get(item.executorId) ?? [];
}

/** Runner owners for several external agents in two queries, keyed by agent id. */
export async function workRunnerOwnerIdsByExecutor(
	db: DbQueryClient,
	orgId: string,
	executorIds: readonly string[],
	now: string,
): Promise<Map<string, string[]>> {
	const result = new Map<string, string[]>();
	if (!executorIds.length) return result;
	const principals = coreTable(db, d1ExternalAgentPrincipals);
	const reports = coreTable(db, d1DispatcherHealthReports);
	const [principalRows, laneRows] = await Promise.all([
		db
			.select({
				principalId: principals.id,
				ownerId: canonicalWorkPartyOwner(db, principals).as("runner_owner_id"),
			})
			.from(principals)
			.where(
				and(
					eq(principals.organizationId, orgId),
					anyIds(db, principals.id, executorIds),
				),
			),
		db
			.selectDistinct({
				executor: reports.executor,
				reportedBy: reports.reportedBy,
			})
			.from(reports)
			.where(
				and(
					eq(reports.orgId, orgId),
					anyIds(db, reports.executor, executorIds),
					gte(
						reports.observedAt,
						new Date(Date.parse(now) - RUNNER_REPORT_WINDOW_MS).toISOString(),
					),
				),
			)
			.orderBy(asc(reports.executor), asc(reports.reportedBy)),
	]);
	const ownerByPrincipal = new Map(
		principalRows.map((row) => [row.principalId, row.ownerId]),
	);
	const lanesByExecutor = new Map<string, (string | null)[]>();
	for (const lane of laneRows) {
		const lanes = lanesByExecutor.get(lane.executor) ?? [];
		if (lanes.length < 50) lanes.push(lane.reportedBy);
		lanesByExecutor.set(lane.executor, lanes);
	}
	for (const executorId of executorIds) {
		const owners = new Set<string>();
		const ownerId = ownerByPrincipal.get(executorId);
		if (ownerId) owners.add(ownerId);
		let known = true;
		for (const reportedBy of lanesByExecutor.get(executorId) ?? []) {
			if (!reportedBy?.startsWith("user:")) {
				known = false;
				break;
			}
			owners.add(reportedBy.slice("user:".length));
		}
		result.set(executorId, known ? [...owners] : []);
	}
	return result;
}
