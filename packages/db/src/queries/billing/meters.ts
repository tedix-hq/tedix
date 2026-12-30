/**
 * Plan usage meters: counted usage per meter, credits charged for usage past
 * the included allowance, and the periodic settlement that posts those
 * charges.
 *
 * Usage is derived from each meter's existing ledger instead of a new event
 * stream: tool runs come from the wallet's provider usage rows, background
 * work from automatic runtime submissions, and storage from the byte columns
 * of the stores the organization keeps. Charges are ordinary credit
 * consumptions whose `meter:<id>:…` source refs both mark them and keep a
 * monotonic cumulative charge idempotent.
 */

import {
	BILLING_METER_IDS,
	type BillingMeterId,
	billingMeterIncluded,
	billingMeterOwedCredits,
	resolveBillingMeterConfig,
} from "@tedix/api-contract/utils/billing-meters";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { DYNAMIC_WORKER_PROVIDER } from "@tedix/api-contract/utils/credit-pricing";
import {
	and,
	eq,
	gt,
	gte,
	inArray,
	isNull,
	lt,
	lte,
	or,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import {
	billingAccounts,
	billingProviderUsage as usage,
} from "../../schema-pg/tables/billing";
import { kernelToolResults as toolResults } from "../../schema-pg/tables/kernel";
import {
	skillRunArtifacts as runArtifacts,
	skillRuns as runs,
} from "../../schema-pg/tables/skills";
import {
	runtimeSubmissions as submissions,
	tediArtifacts as artifacts,
	tedis,
} from "../../schema-pg/tables/tedis";
import { workspaceOutputIndex as outputs } from "../../schema-pg/tables/workspaces";
import { billingAccessEndsAtSql } from "./access-cutoff";
import { buildCreditConsumptionStatements } from "./credit-consumption";
import { usageResetCutoffQuery } from "./credit-pool";
import { getBillingEntitlement } from "./entitlements";
import {
	getChargedCreditsByMeter,
	meterChargedCreditsQuery,
	METER_CREDIT_KIND,
	toolRunResetChargePrefix,
} from "./meter-charges";

/** Automatic (scheduled or system) run starts count toward background work. */
const BACKGROUND_WORK_SOURCE_KINDS = [
	"skill_workflow",
	"workflow",
	"system",
] as const;

export interface OrgMeterUsage {
	toolRuns: number;
	resetToolRuns: number;
	backgroundWorkStarts: number;
	storageBytes: number;
	/** Live (not retired) tedis — the agents per-agent allowances size on. */
	activeAgents: number;
}

interface MeterPeriod {
	organizationId: string;
	periodStart: string;
	periodEnd: string;
}

type MeterPeriodWithReset = MeterPeriod & {
	usageResetThroughMs?: number | null;
};

function toolRunsQuery(
	db: DbQueryClient,
	input: MeterPeriodWithReset & { pendingFlushId?: string },
) {
	// One flush group writes a `runs` count on each of its anonymous/named
	// rows; group on the shared provider usage id prefix so it counts once.
	const groupRef = sql`replace(replace(${usage.providerUsageId}, ':anonymous', ''), ':named', '')`;
	const runsInGroup = sql`CASE WHEN jsonb_typeof(${usage.metadata} -> 'runs') = 'number'
		THEN (${usage.metadata} ->> 'runs')::numeric ELSE 0 END`;
	const cutoff = input.usageResetThroughMs;
	const resetRuns =
		cutoff == null
			? sql`0`
			: sql`CASE WHEN jsonb_typeof(${usage.metadata} -> 'runTimesMs') = 'array' THEN (
			SELECT count(*) FROM jsonb_array_elements_text(${usage.metadata} -> 'runTimesMs') AS run_time
			WHERE run_time::bigint <= ${cutoff}
		) WHEN ${usage.occurredAt}::timestamptz <= to_timestamp(${cutoff}::double precision / 1000)
			THEN ${runsInGroup} ELSE 0 END`;
	const toolRunGroups = db.$with("meter_tool_run_groups").as(
		db
			.select({
				runs: sql<number>`MAX(${runsInGroup})`.as("runs"),
				resetRuns: sql<number>`MAX(${resetRuns})`.as("reset_runs"),
			})
			.from(usage)
			.where(
				and(
					eq(usage.organizationId, input.organizationId),
					eq(usage.provider, DYNAMIC_WORKER_PROVIDER),
					eq(usage.usageKind, "other"),
					input.pendingFlushId
						? sql`NOT starts_with(${usage.providerUsageId}, ${`wallet:${input.pendingFlushId}:`})`
						: undefined,
					gte(usage.occurredAt, input.periodStart),
					lt(usage.occurredAt, input.periodEnd),
				),
			)
			.groupBy(groupRef),
	);
	return db
		.with(toolRunGroups)
		.select({
			total: sql<number>`COALESCE(SUM(${toolRunGroups.runs}), 0)`,
			reset: sql<number>`COALESCE(SUM(${toolRunGroups.resetRuns}), 0)`.as(
				"reset",
			),
		})
		.from(toolRunGroups);
}

function liveAgentsQuery(db: DbQueryClient, organizationId: string) {
	return db
		.select({ total: sql<number>`COUNT(*)` })
		.from(tedis)
		.where(
			and(eq(tedis.organizationId, organizationId), isNull(tedis.retiredAt)),
		);
}

/** Posted tool runs and the current allowance, excluding a claim still in the wallet. */
export async function getToolRunAllowance(
	db: DbClient,
	input: MeterPeriodWithReset & { pendingFlushId?: string },
): Promise<{
	used: number;
	included: number;
	creditsPerRun: number;
	chargedCredits: number;
	/** Posted runs made through the cutoff still occupy the unit allowance. */
	resetRuns?: number;
}> {
	const entitlement = await getBillingEntitlement(db, input.organizationId);
	const config = resolveBillingMeterConfig(
		entitlement?.plan?.metadata,
	).tool_runs;
	const [used, agents, charged] = await db.batch([
		toolRunsQuery(db, input),
		liveAgentsQuery(db, input.organizationId),
		meterChargedCreditsQuery(db, { ...input, meter: "tool_runs" }),
	]);
	const included = billingMeterIncluded(config, Number(agents[0]?.total ?? 0));
	return {
		used: Number(used[0]?.total ?? 0),
		included,
		creditsPerRun: config.creditsPerUnit / config.chargeUnitSize,
		chargedCredits: Number(charged[0]?.total ?? 0),
		...(input.usageResetThroughMs == null
			? {}
			: { resetRuns: Number(used[0]?.reset ?? 0) }),
	};
}

/** Tool runs this period past the plan's allowance, and the price of each. */
export async function getToolRunOverage(db: DbClient, input: MeterPeriod) {
	const { used, included, creditsPerRun } = await getToolRunAllowance(
		db,
		input,
	);
	return { runs: Math.max(0, used - included), creditsPerRun };
}

export function buildOrgMeterUsageReads(
	db: DbQueryClient,
	input: MeterPeriodWithReset,
) {
	return {
		tool_runs: toolRunsQuery(db, input),
		background_work: db
			.select({ total: sql<number>`COUNT(*)` })
			.from(submissions)
			.where(
				and(
					eq(submissions.organizationId, input.organizationId),
					inArray(submissions.sourceKind, [...BACKGROUND_WORK_SOURCE_KINDS]),
					gte(submissions.createdAt, input.periodStart),
					lt(submissions.createdAt, input.periodEnd),
				),
			),
		artifact_bytes: db
			.select({
				total: sql<number>`COALESCE(SUM(${artifacts.sizeBytes}), 0)`,
			})
			.from(artifacts)
			.where(eq(artifacts.organizationId, input.organizationId)),
		tool_result_bytes: db
			.select({
				total: sql<number>`COALESCE(SUM(${toolResults.byteSize}), 0)`,
			})
			.from(toolResults)
			.where(
				and(
					eq(toolResults.organizationId, input.organizationId),
					isNull(toolResults.evictedAt),
				),
			),
		run_artifact_bytes: db
			.select({
				total: sql<number>`COALESCE(SUM(${runArtifacts.sizeBytes}), 0)`,
			})
			.from(runArtifacts)
			.innerJoin(runs, eq(runArtifacts.runId, runs.id))
			.where(eq(runs.organizationId, input.organizationId)),
		output_bytes: db
			.select({
				total: sql<number>`COALESCE(SUM(${outputs.contentBytes}), 0)`,
			})
			.from(outputs)
			.where(eq(outputs.organizationId, input.organizationId)),
		active_agents: liveAgentsQuery(db, input.organizationId),
	};
}

/** Used units this period for every meter, plus the live agent count. */
export async function getOrgMeterUsage(
	db: DbClient,
	input: MeterPeriodWithReset,
): Promise<OrgMeterUsage> {
	const reads = buildOrgMeterUsageReads(db, input);
	const [
		toolRuns,
		backgroundWork,
		artifactBytes,
		toolResultBytes,
		runArtifactBytes,
		outputBytes,
		agents,
	] = await db.batch([
		reads.tool_runs,
		reads.background_work,
		reads.artifact_bytes,
		reads.tool_result_bytes,
		reads.run_artifact_bytes,
		reads.output_bytes,
		reads.active_agents,
	]);

	const n = (rows: { total: number | null }[]) => Number(rows[0]?.total ?? 0);
	return {
		toolRuns: n(toolRuns),
		resetToolRuns: Number(toolRuns[0]?.reset ?? 0),
		backgroundWorkStarts: n(backgroundWork),
		storageBytes:
			n(artifactBytes) +
			n(toolResultBytes) +
			n(runArtifactBytes) +
			n(outputBytes),
		activeAgents: n(agents),
	};
}

export interface OrgMeterRollup {
	id: BillingMeterId;
	included: number;
	used: number;
	chargedCredits: number;
}

/** Included, used and charged figures for every meter of one organization. */
export async function getOrgMeterRollup(
	db: DbClient,
	input: {
		organizationId: string;
		periodStart: string;
		periodEnd: string;
		planMetadata: Record<string, JsonValue> | null;
	},
): Promise<{ meters: OrgMeterRollup[]; activeAgents: number }> {
	const config = resolveBillingMeterConfig(input.planMetadata);
	const usage = await getOrgMeterUsage(db, input);
	const usedByMeter: Record<BillingMeterId, number> = {
		tool_runs: usage.toolRuns,
		background_work: usage.backgroundWorkStarts,
		storage: usage.storageBytes,
	};
	const charged = await getChargedCreditsByMeter(db, input);
	const meters: OrgMeterRollup[] = BILLING_METER_IDS.map((id) => ({
		id,
		included: billingMeterIncluded(config[id], usage.activeAgents),
		used: usedByMeter[id],
		chargedCredits: charged[id],
	}));
	return { meters, activeAgents: usage.activeAgents };
}

/** Billing accounts whose period is live at `now` and not cut off by a cancellation. */
export async function listBillingAccountsForMeterSettlement(
	db: DbClient,
	now: string,
): Promise<{ organizationId: string }[]> {
	const accessEndsAt = billingAccessEndsAtSql(billingAccounts);
	return db
		.select({ organizationId: billingAccounts.organizationId })
		.from(billingAccounts)
		.where(
			and(
				inArray(billingAccounts.status, ["trial", "active"]),
				lte(billingAccounts.periodStart, now),
				gt(billingAccounts.periodEnd, now),
				or(isNull(accessEndsAt), gt(accessEndsAt, now)),
			),
		);
}

/**
 * Post each meter's cumulative overage growth as one credit consumption.
 * `meter:<id>:settle:<period>:<owed>` source refs make a retried tick record
 * nothing twice: the delta is owed minus already-charged, and a replayed
 * charge conflicts on its source ref.
 */
export async function settleOrgBillingMeters(
	db: DbClient,
	input: { organizationId: string; now: string },
): Promise<{ chargedCredits: number }> {
	const entitlement = await getBillingEntitlement(db, input.organizationId);
	const account = entitlement?.account;
	if (
		!account ||
		!entitlement.plan ||
		(account.status !== "trial" && account.status !== "active") ||
		input.now < account.periodStart ||
		input.now >= account.periodEnd
	)
		return { chargedCredits: 0 };
	const config = resolveBillingMeterConfig(entitlement.plan.metadata);
	const period = {
		organizationId: input.organizationId,
		periodStart: account.periodStart,
		periodEnd: account.periodEnd,
	};
	const [reset] = await usageResetCutoffQuery(db, period);
	const cutoff = reset?.cutoff ?? null;
	const usage = await getOrgMeterUsage(db, {
		...period,
		usageResetThroughMs: cutoff,
	});
	const resetRuns = usage.resetToolRuns;
	const usedByMeter: Record<BillingMeterId, number> = {
		tool_runs: usage.toolRuns - resetRuns,
		background_work: usage.backgroundWorkStarts,
		storage: usage.storageBytes,
	};
	const chargedByMeter = await getChargedCreditsByMeter(db, {
		organizationId: input.organizationId,
		periodStart: account.periodStart,
		usageResetThroughMs: cutoff,
	});
	const statements = [];
	let chargedCredits = 0;
	for (const meter of BILLING_METER_IDS) {
		const isToolRun = meter === "tool_runs";
		const included = Math.max(
			0,
			billingMeterIncluded(config[meter], usage.activeAgents) -
				(isToolRun ? resetRuns : 0),
		);
		const owed = billingMeterOwedCredits(
			config[meter],
			included,
			usedByMeter[meter],
		);
		const delta = owed - chargedByMeter[meter];
		if (delta <= 0) continue;
		chargedCredits += delta;
		statements.push(
			...buildCreditConsumptionStatements(db, {
				id: crypto.randomUUID(),
				organizationId: input.organizationId,
				kind: METER_CREDIT_KIND[meter],
				sourceRef:
					isToolRun && cutoff !== null
						? `${toolRunResetChargePrefix(account.periodStart, cutoff)}${owed}`
						: `meter:${meter}:settle:${account.periodStart}:${owed}`,
				periodStart: account.periodStart,
				periodEnd: account.periodEnd,
				credits: sql<number>`CAST(${delta} AS BIGINT)`,
				now: input.now,
				stripeEnvironment: account.stripeEnvironment ?? undefined,
				usageResetFence: isToolRun ? { throughMs: cutoff } : undefined,
			}),
		);
	}
	if (statements.length > 0)
		await db.batch(statements as unknown as Parameters<typeof db.batch>[0]);
	return { chargedCredits };
}
