/**
 * Activity readers behind the active-agent count: which tedis and registered
 * external agents did work inside a billing period, and when they last did.
 *
 * Activity sources:
 *  - kernel_runtime_runs    — a run delegated to a tedi (delegated_tedi_id,
 *                             or the metadata-derived target_tedi_id)
 *  - skill_runs             — a factory/skill run on a tedi
 *  - tedi_call_costs        — an AI-gateway call attributed to a tedi
 *  - external_agent_attributions — verified external-agent work (attempts and
 *                             mcp_execution tool calls alike)
 *
 * Timestamp note: skill_runs.started_at mixes `YYYY-MM-DD HH:MM:SS` and ISO
 * text, so its bounds compare through a datetime() normalization like
 * skillRunTimestamp in queries/skill-runs/list.ts. The other columns are written
 * as UTC ISO by every insert path and stay raw so their indexes still apply
 * (see queries/billing/usage-window.ts).
 */

import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { getLogStores } from "../../log-stores";
import { coreTable } from "../../core-store/client";
import { overlappingLogPartitions } from "../../utils/log-store";
import { coreStore } from "../../core-store/dialect";
import { kernelRuntimeRuns as schemaKernelRuntimeRuns } from "../../schema/kernel-runtime-runs";
import { skillRuns as schemaSkillRuns } from "../../schema/cognitive";
import { externalAgentAttributions as schemaExternalAgentAttributions } from "../../schema/external-agent-identity";
import { tediCallCosts as schemaTediCallCosts } from "../../schema/tedi-usage";
import {
	type BillingActivityPeriod,
	inPeriod,
	mergeActivity,
	readLatestAgentActivity,
} from "./activity-period";

/** Tedis active in the period: kernel runs, skill runs and gateway calls. */
export async function activeTediIds(
	db: DbClient,
	params: BillingActivityPeriod,
): Promise<Map<string, string>> {
	const runs = coreTable(db, schemaKernelRuntimeRuns);
	const runTedi = sql`COALESCE(${runs.delegatedTediId}, ${runs.targetTediId})`;
	const runRows = await db
		.select({
			agentId: sql<string | null>`${runTedi}`.as("agent_id"),
			lastAt: sql<string | null>`MAX(${runs.createdAt})`.as("last_at"),
		})
		.from(runs)
		.where(
			and(
				eq(runs.organizationId, params.organizationId),
				sql`${runTedi} IS NOT NULL`,
				...inPeriod(db, sql`${runs.createdAt}`, params, false),
			),
		)
		.groupBy(runTedi);

	const skills = coreTable(db, schemaSkillRuns);
	const skillRows = await db
		.select({
			agentId: skills.tediId,
			lastAt: sql<string | null>`MAX(${skills.startedAt})`.as("last_at"),
		})
		.from(skills)
		.where(
			and(
				eq(skills.organizationId, params.organizationId),
				isNotNull(skills.startedAt),
				...inPeriod(db, sql`${skills.startedAt}`, params, true),
			),
		)
		.groupBy(skills.tediId);

	const costs = coreTable(db, schemaTediCallCosts);
	const costRows =
		coreStore(db) === "postgres"
			? await readLatestAgentActivity(
					db,
					params,
					costs,
					costs.orgId,
					costs.tediId,
					costs.snapshotAt,
				)
			: await db
					.select({
						agentId: costs.tediId,
						lastAt: sql<string | null>`MAX(${costs.snapshotAt})`.as("last_at"),
					})
					.from(costs)
					.where(
						and(
							eq(costs.orgId, params.organizationId),
							isNotNull(costs.tediId),
							...inPeriod(db, sql`${costs.snapshotAt}`, params, false),
						),
					)
					.groupBy(costs.tediId);

	return mergeActivity([...runRows, ...skillRows, ...costRows]);
}

/** Registered external agents with verified activity inside the period. */
export async function activeExternalPrincipalIds(
	db: DbClient,
	params: BillingActivityPeriod,
): Promise<Map<string, string>> {
	const attributions = coreTable(db, schemaExternalAgentAttributions);
	// Read core first so a retention copy racing the query is visible in at
	// least one store. MAX per principal also deduplicates overlapping copies.
	const core =
		coreStore(db) === "postgres"
			? await readLatestAgentActivity(
					db,
					params,
					attributions,
					attributions.organizationId,
					attributions.principalId,
					attributions.occurredAt,
				)
			: await db
					.select({
						agentId: sql<string>`${attributions.principalId}`.as("agent_id"),
						lastAt: sql<string | null>`MAX(${attributions.occurredAt})`.as(
							"last_at",
						),
					})
					// Seek the period instead of reading the tenant's entire history.
					.from(
						sql`${attributions} INDEXED BY idx_external_agent_attribution_occurred`,
					)
					.where(
						and(
							eq(attributions.organizationId, params.organizationId),
							...inPeriod(db, sql`${attributions.occurredAt}`, params, false),
						),
					)
					.groupBy(attributions.principalId);
	const partitions = await overlappingLogPartitions(
		getLogStores(db)?.partitions ?? [],
		{ from: params.periodStart, to: params.periodEnd, searchWriter: true },
	);
	const logs = await Promise.all(
		partitions.map((store) =>
			readLatestAgentActivity(
				store,
				params,
				schemaExternalAgentAttributions,
				schemaExternalAgentAttributions.organizationId,
				schemaExternalAgentAttributions.principalId,
				schemaExternalAgentAttributions.occurredAt,
			),
		),
	);
	return mergeActivity([...core, ...logs.flat()]);
}
