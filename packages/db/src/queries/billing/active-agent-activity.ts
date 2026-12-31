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
 * text, so its bounds normalize both formats. The other columns are written
 * as UTC ISO by every insert path and stay raw so their indexes still apply
 * (see queries/billing/usage-window.ts).
 */

import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { getLogStores } from "../../log-stores";
import { overlappingLogPartitions } from "../../utils/log-store";
import {
	externalAgentAttributions as attributions,
	externalAgentPrincipals as principals,
} from "../../schema-pg/tables/external-agents";
import { kernelRuntimeRuns as runs } from "../../schema-pg/tables/kernel";
import { skillRuns as skills } from "../../schema-pg/tables/skills";
import { tediCallCosts as costs } from "../../schema-pg/tables/tedis";
import { externalAgentAttributions as logAttributions } from "../../schema/external-agent-identity";
import {
	type ActivityRow,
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
				...inPeriod(sql`${runs.createdAt}`, params, false),
			),
		)
		.groupBy(runTedi);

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
				...inPeriod(sql`${skills.startedAt}`, params, true),
			),
		)
		.groupBy(skills.tediId);

	const costRows = await readLatestAgentActivity(
		db,
		params,
		costs,
		costs.orgId,
		costs.tediId,
		costs.snapshotAt,
	);

	return mergeActivity([...runRows, ...skillRows, ...costRows]);
}

/** Registered external agents with verified activity inside the period. */
export async function activeExternalPrincipalIds(
	db: DbClient,
	params: BillingActivityPeriod,
): Promise<Map<string, string>> {
	// Read core first so a retention copy racing the query is visible in at
	// least one store. MAX per principal also deduplicates overlapping copies.
	// Core receipts reference a session and therefore a principal in the same
	// organization. Keep retired principals and seek once per principal.
	// Use the full index key as the range and order so Postgres cannot favor
	// a timestamp-only index that scans other principals' receipts.
	const receiptKey = sql`(${attributions.organizationId}, ${attributions.principalId}, ${attributions.occurredAt})`;
	const core = await db.all<ActivityRow>(sql`
		SELECT ${principals.id} AS "agentId", latest.last_at AS "lastAt"
		FROM ${principals}
		CROSS JOIN LATERAL (
			SELECT ${attributions.occurredAt} AS last_at
			FROM ${attributions}
			WHERE ${receiptKey} >= (${principals.organizationId}, ${principals.id}, ${params.periodStart})
				AND ${receiptKey} < (${principals.organizationId}, ${principals.id}, ${params.periodEnd})
			ORDER BY ${attributions.organizationId} DESC, ${attributions.principalId} DESC, ${attributions.occurredAt} DESC
			LIMIT 1
		) AS latest
		WHERE ${principals.organizationId} = ${params.organizationId}
	`);
	const partitions = await overlappingLogPartitions(
		getLogStores(db)?.partitions ?? [],
		{ from: params.periodStart, to: params.periodEnd, searchWriter: true },
	);
	const logs = await Promise.all(
		partitions.map((store) =>
			readLatestAgentActivity(
				store,
				params,
				logAttributions,
				logAttributions.organizationId,
				logAttributions.principalId,
				logAttributions.occurredAt,
			),
		),
	);
	const latest = mergeActivity([...core, ...logs.flat()]);
	// The newest row of each principal, one principal at a time, so an indexed
	// archive opens a chunk or two per principal instead of the whole period.
	for (const source of getLogStores(db)?.archives ?? []) {
		const seen: string[] = [];
		for (;;) {
			const {
				rows: [row],
			} = await source.readPage<typeof attributions.$inferSelect>({
				table: "external_agent_attributions",
				ownerId: params.organizationId,
				from: params.periodStart,
				to: params.periodEnd,
				// Rows at the period's end belong to the next period.
				cursor: `${params.periodEnd}\u0000`,
				filters: { principal_id: { notIn: seen } },
				limit: 1,
				order: "desc",
			});
			if (!row) break;
			if (seen.includes(row.principalId))
				throw new Error("Log archive ignored its principal filter");
			seen.push(row.principalId);
			if (row.occurredAt > (latest.get(row.principalId) ?? ""))
				latest.set(row.principalId, row.occurredAt);
		}
	}
	return latest;
}
