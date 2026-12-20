/**
 * Active managed agents per billing period: a tedi or a registered external
 * agent with at least one run or gateway tool call inside the period. The
 * count and the agent list feed the organization's bill at the plan's
 * per-agent price (pricing note 3fa5ca99: about EUR 15 per active agent).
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

import { type SQL, and, eq, isNotNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import { getLogStores } from "../../log-stores";
import { coreTable } from "../../core-store/client";
import { overlappingLogPartitions } from "../../utils/log-store";
import { anyIds, coreStore } from "../../core-store/dialect";
import { billingPlanVersions as schemaBillingPlanVersions } from "../../schema/billing";
import { kernelRuntimeRuns as schemaKernelRuntimeRuns } from "../../schema/kernel-runtime-runs";
import { skillRuns as schemaSkillRuns } from "../../schema/cognitive";
import {
	externalAgentAttributions as schemaExternalAgentAttributions,
	externalAgentPrincipals as schemaExternalAgentPrincipals,
} from "../../schema/external-agent-identity";
import { tedis as schemaTedis } from "../../schema/tedis";
import { tediCallCosts as schemaTediCallCosts } from "../../schema/tedi-usage";

export interface ListActiveBillingAgentsParams {
	organizationId: string;
	/** Period bounds as UTC ISO text: [periodStart, periodEnd). */
	periodStart: string;
	periodEnd: string;
}

export interface ActiveBillingAgent {
	kind: "tedi" | "external_agent";
	/** tedi id or external agent principal id. */
	id: string;
	name: string;
	/** Latest observed activity timestamp inside the period. */
	lastActivityAt: string;
}

/**
 * Mixed-format timestamp normalized to UTC seconds: `datetime()` on D1,
 * a validity-guarded timestamptz cast on Postgres. Same trade-off as
 * `skillRunTimestamp` — reads both `YYYY-MM-DD HH:MM:SS` and ISO text.
 */
function periodTimestamp(db: DbClient, value: SQL): SQL {
	return coreStore(db) === "postgres"
		? sql`CASE WHEN pg_input_is_valid(${value}, 'timestamp with time zone') THEN date_trunc('second', CASE WHEN ${value} ~ '(Z|z|[+-][0-9]{2}:?[0-9]{2})$' THEN ${value}::timestamptz ELSE ${value}::timestamp AT TIME ZONE 'UTC' END) END`
		: sql`datetime(${value})`;
}

function inPeriod(
	db: DbClient,
	value: SQL,
	params: ListActiveBillingAgentsParams,
	normalize: boolean,
): SQL[] {
	const column = normalize ? periodTimestamp(db, value) : value;
	const start = normalize
		? periodTimestamp(db, sql`${params.periodStart}`)
		: sql`${params.periodStart}`;
	const end = normalize
		? periodTimestamp(db, sql`${params.periodEnd}`)
		: sql`${params.periodEnd}`;
	return [sql`${column} >= ${start}`, sql`${column} < ${end}`];
}

interface ActivityRow {
	agentId: string | null;
	lastAt: string | null;
}

/** Merge per-agent rows from several sources into id → latest activity. */
function mergeActivity(rows: readonly ActivityRow[]): Map<string, string> {
	const latest = new Map<string, string>();
	for (const row of rows) {
		if (!row.agentId || !row.lastAt) continue;
		const current = latest.get(row.agentId);
		if (!current || row.lastAt > current) latest.set(row.agentId, row.lastAt);
	}
	return latest;
}

/** Tedis active in the period: kernel runs, skill runs and gateway calls. */
async function activeTediIds(
	db: DbClient,
	params: ListActiveBillingAgentsParams,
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
async function activeExternalPrincipalIds(
	db: DbClient,
	params: ListActiveBillingAgentsParams,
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
						agentId: attributions.principalId,
						lastAt: sql<string | null>`MAX(${attributions.occurredAt})`.as(
							"last_at",
						),
					})
					.from(attributions)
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

function readLatestAgentActivity(
	store: DbQueryClient,
	{ organizationId, periodStart, periodEnd }: ListActiveBillingAgentsParams,
	table: typeof schemaExternalAgentAttributions | typeof schemaTediCallCosts,
	orgColumn: { name: string },
	agentColumn: { name: string },
	timeColumn: { name: string },
) {
	const org = sql.identifier(orgColumn.name);
	const agent = sql.identifier(agentColumn.name);
	const time = sql.identifier(timeColumn.name);
	// A logs partition can overlap the period but contain only older receipts
	// for this tenant. One org/time index seek then avoids walking its agents.
	const hasPeriodReceipts =
		coreStore(store) === "postgres"
			? sql``
			: sql`
		WHERE EXISTS (
			SELECT 1 FROM ${table}
			WHERE ${org} = ${organizationId}
				AND ${time} >= ${periodStart} AND ${time} < ${periodEnd}
		)`;
	// Seek to each distinct agent and its last receipt in the period. Reading
	// the IDs from receipts also preserves historical IDs absent from the directory.
	return store.all<ActivityRow>(sql`
		WITH RECURSIVE agents(agent_id) AS (
			SELECT (SELECT MIN(${agent}) FROM ${table} WHERE ${org} = ${organizationId})
			${hasPeriodReceipts}
			UNION ALL
			SELECT (
				SELECT MIN(receipt.${agent})
				FROM ${table} AS receipt
				WHERE receipt.${org} = ${organizationId}
					AND receipt.${agent} > agents.agent_id
			)
			FROM agents
			WHERE agent_id IS NOT NULL
		)
		SELECT agents.agent_id AS "agentId", (
			SELECT MAX(receipt.${time})
			FROM ${table} AS receipt
			WHERE receipt.${org} = ${organizationId}
				AND receipt.${agent} = agents.agent_id
				AND receipt.${time} >= ${periodStart}
				AND receipt.${time} < ${periodEnd}
		) AS "lastAt"
		FROM agents
		WHERE agent_id IS NOT NULL
	`);
}

/**
 * The managed agents active in one billing period, with display names.
 * Tedis and external principals that have since been retired still count —
 * the period's activity, not current liveness, is what is billed.
 */
export async function listActiveBillingAgents(
	db: DbClient,
	params: ListActiveBillingAgentsParams,
): Promise<ActiveBillingAgent[]> {
	const [tediActivity, externalActivity] = await Promise.all([
		activeTediIds(db, params),
		activeExternalPrincipalIds(db, params),
	]);

	const agents: ActiveBillingAgent[] = [];
	const tediIds = [...tediActivity.keys()];
	if (tediIds.length) {
		const tedis = coreTable(db, schemaTedis);
		const names = await db
			.select({
				id: tedis.id,
				name: tedis.name,
				displayName: tedis.displayName,
			})
			.from(tedis)
			.where(
				and(
					eq(tedis.organizationId, params.organizationId),
					anyIds(db, tedis.id, tediIds),
				),
			);
		const nameById = new Map(
			names.map((row) => [
				row.id,
				row.displayName?.trim() || row.name?.trim() || row.id,
			]),
		);
		for (const [id, lastActivityAt] of tediActivity)
			agents.push({
				kind: "tedi",
				id,
				name: nameById.get(id) ?? id,
				lastActivityAt,
			});
	}

	const principalIds = [...externalActivity.keys()];
	if (principalIds.length) {
		const principals = coreTable(db, schemaExternalAgentPrincipals);
		const names = await db
			.select({ id: principals.id, displayName: principals.displayName })
			.from(principals)
			.where(
				and(
					eq(principals.organizationId, params.organizationId),
					anyIds(db, principals.id, principalIds),
				),
			);
		const nameById = new Map(
			names.map((row) => [row.id, row.displayName?.trim() || row.id]),
		);
		for (const [id, lastActivityAt] of externalActivity)
			agents.push({
				kind: "external_agent",
				id,
				name: nameById.get(id) ?? id,
				lastActivityAt,
			});
	}

	agents.sort(
		(a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
	);
	return agents;
}

export interface PlanAgentPricing {
	/** Per-active-agent monthly price in micros. */
	activeAgentMicros: number;
	/** A cheaper price for each agent beyond `aboveAgents`, when the plan has one. */
	activeAgentVolume: { aboveAgents: number; micros: number } | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveMicros(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: 0;
}

/**
 * The plan version's per-active-agent pricing, carried in plan metadata as
 * `pricing` (`BillingPlanPricingMetadataSchema`): `activeAgentMicros` per
 * active agent, optionally dropping to `activeAgentVolume.micros` for every
 * agent beyond `aboveAgents`. Absent or non-positive values mean the meter is
 * not priced on that plan version: 0.
 */
export async function getPlanAgentPricing(
	db: DbClient,
	planVersionId: string,
): Promise<PlanAgentPricing> {
	const plans = coreTable(db, schemaBillingPlanVersions);
	const [row] = await db
		.select({ metadata: plans.metadata })
		.from(plans)
		.where(eq(plans.id, planVersionId))
		.limit(1);
	const metadata = row?.metadata ?? {};
	const pricing = isRecord(metadata.pricing) ? metadata.pricing : {};
	const volume = isRecord(pricing.activeAgentVolume)
		? pricing.activeAgentVolume
		: null;
	const aboveAgents = volume?.aboveAgents;
	const volumeMicros = positiveMicros(volume?.micros);
	return {
		activeAgentMicros: positiveMicros(pricing.activeAgentMicros),
		activeAgentVolume:
			Number.isInteger(aboveAgents) &&
			(aboveAgents as number) >= 0 &&
			volumeMicros > 0
				? { aboveAgents: aboveAgents as number, micros: volumeMicros }
				: null,
	};
}

/** The period's agent charge: flat price, with the volume tier when it applies. */
export function activeAgentsAmountMicros(
	activeCount: number,
	pricing: PlanAgentPricing,
): number {
	const { activeAgentMicros, activeAgentVolume } = pricing;
	if (!activeAgentVolume || activeCount <= activeAgentVolume.aboveAgents)
		return activeCount * activeAgentMicros;
	return (
		activeAgentVolume.aboveAgents * activeAgentMicros +
		(activeCount - activeAgentVolume.aboveAgents) * activeAgentVolume.micros
	);
}
