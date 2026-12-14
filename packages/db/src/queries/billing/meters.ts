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
import { and, eq, gt, gte, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import {
	billingAccounts as schemaBillingAccounts,
	billingCreditConsumptions as schemaBillingCreditConsumptions,
	billingProviderUsage as schemaBillingProviderUsage,
} from "../../schema/billing";
import {
	skillRuns as schemaSkillRuns,
	skillRunArtifacts as schemaSkillRunArtifacts,
} from "../../schema/cognitive";
import {
	kernelToolResults as schemaKernelToolResults,
	tediArtifacts as schemaTediArtifacts,
} from "../../schema/cognitive-runtime";
import { runtimeSubmissions as schemaRuntimeSubmissions } from "../../schema/runtime-submissions";
import { tedis as schemaTedis } from "../../schema/tedis";
import { workspaceOutputIndex as schemaWorkspaceOutputIndex } from "../../schema/workspace-feed";
import { buildCreditConsumptionStatements } from "./credit-consumption";
import { getBillingEntitlement } from "./plans";

/** Automatic (scheduled or system) run starts count toward background work. */
const BACKGROUND_WORK_SOURCE_KINDS = [
	"skill_workflow",
	"workflow",
	"system",
] as const;

/** The credit kind a meter's charges post as. */
const METER_CREDIT_KIND = {
	tool_runs: "code_run",
	background_work: "service",
	storage: "service",
} as const;

export interface OrgMeterUsage {
	toolRuns: number;
	backgroundWorkStarts: number;
	storageBytes: number;
	/** Live (not retired) tedis — the agents per-agent allowances size on. */
	activeAgents: number;
}

/** Used units this period for every meter, plus the live agent count. */
export async function getOrgMeterUsage(
	db: DbClient,
	input: { organizationId: string; periodStart: string; periodEnd: string },
): Promise<OrgMeterUsage> {
	const usage = coreTable(db, schemaBillingProviderUsage);
	const submissions = coreTable(db, schemaRuntimeSubmissions);
	const artifacts = coreTable(db, schemaTediArtifacts);
	const toolResults = coreTable(db, schemaKernelToolResults);
	const runArtifacts = coreTable(db, schemaSkillRunArtifacts);
	const runs = coreTable(db, schemaSkillRuns);
	const outputs = coreTable(db, schemaWorkspaceOutputIndex);
	const tedisTable = coreTable(db, schemaTedis);

	// One flush group writes a `runs` count on each of its anonymous/named
	// rows; group on the shared provider usage id prefix so it counts once.
	const groupRef = sql`replace(replace(${usage.providerUsageId}, ':anonymous', ''), ':named', '')`;
	const toolRunGroups = db.$with("meter_tool_run_groups").as(
		db
			.select({
				runs: sql<number>`MAX(${jsonRead(db, usage.metadata, ["runs"], "number")})`.as(
					"runs",
				),
			})
			.from(usage)
			.where(
				and(
					eq(usage.organizationId, input.organizationId),
					eq(usage.provider, DYNAMIC_WORKER_PROVIDER),
					eq(usage.usageKind, "other"),
					gte(usage.occurredAt, input.periodStart),
					lt(usage.occurredAt, input.periodEnd),
				),
			)
			.groupBy(groupRef),
	);

	const [
		toolRuns,
		backgroundWork,
		artifactBytes,
		toolResultBytes,
		runArtifactBytes,
		outputBytes,
		agents,
	] = await db.batch([
		db
			.with(toolRunGroups)
			.select({ total: sql<number>`COALESCE(SUM(${toolRunGroups.runs}), 0)` })
			.from(toolRunGroups),
		db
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
		db
			.select({
				total: sql<number>`COALESCE(SUM(${artifacts.sizeBytes}), 0)`,
			})
			.from(artifacts)
			.where(eq(artifacts.organizationId, input.organizationId)),
		db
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
		db
			.select({
				total: sql<number>`COALESCE(SUM(${runArtifacts.sizeBytes}), 0)`,
			})
			.from(runArtifacts)
			.innerJoin(runs, eq(runArtifacts.runId, runs.id))
			.where(eq(runs.organizationId, input.organizationId)),
		db
			.select({
				total: sql<number>`COALESCE(SUM(${outputs.contentBytes}), 0)`,
			})
			.from(outputs)
			.where(eq(outputs.organizationId, input.organizationId)),
		db
			.select({ total: sql<number>`COUNT(*)` })
			.from(tedisTable)
			.where(
				and(
					eq(tedisTable.organizationId, input.organizationId),
					isNull(tedisTable.retiredAt),
				),
			),
	]);

	const n = (rows: { total: number | null }[]) => Number(rows[0]?.total ?? 0);
	return {
		toolRuns: n(toolRuns),
		backgroundWorkStarts: n(backgroundWork),
		storageBytes:
			n(artifactBytes) +
			n(toolResultBytes) +
			n(runArtifactBytes) +
			n(outputBytes),
		activeAgents: n(agents),
	};
}

function meterChargePredicate(
	consumptions: ReturnType<
		typeof coreTable<typeof schemaBillingCreditConsumptions>
	>,
	meter: BillingMeterId,
) {
	if (meter === "tool_runs")
		// Wallet flushes charged each run before the meter took over; counting
		// them keeps a mid-period cutover from billing the allowance twice.
		return and(
			eq(consumptions.kind, METER_CREDIT_KIND[meter]),
			sql`(${consumptions.sourceRef} LIKE 'meter:tool_runs:%' OR ${consumptions.sourceRef} LIKE 'wallet:%')`,
		);
	return and(
		eq(consumptions.kind, METER_CREDIT_KIND[meter]),
		sql`${consumptions.sourceRef} LIKE ${`meter:${meter}:%`}`,
	);
}

function meterChargedCreditsQuery(
	db: DbClient,
	input: { organizationId: string; periodStart: string; meter: BillingMeterId },
) {
	const consumptions = coreTable(db, schemaBillingCreditConsumptions);
	return db
		.select({ total: sql<number>`COALESCE(SUM(${consumptions.credits}), 0)` })
		.from(consumptions)
		.where(
			and(
				eq(consumptions.organizationId, input.organizationId),
				eq(consumptions.periodStart, input.periodStart),
				meterChargePredicate(consumptions, input.meter),
			),
		);
}

/** Credits a meter already charged this period (settled and wallet-era). */
export async function getMeterChargedCredits(
	db: DbClient,
	input: {
		organizationId: string;
		periodStart: string;
		meter: BillingMeterId;
	},
): Promise<number> {
	const [row] = await meterChargedCreditsQuery(db, input);
	return Number(row?.total ?? 0);
}

/** Every meter's charged credits this period, read in one batch. */
async function getChargedCreditsByMeter(
	db: DbClient,
	input: { organizationId: string; periodStart: string },
): Promise<Record<BillingMeterId, number>> {
	const [toolRuns, backgroundWork, storage] = await db.batch([
		meterChargedCreditsQuery(db, { ...input, meter: "tool_runs" }),
		meterChargedCreditsQuery(db, { ...input, meter: "background_work" }),
		meterChargedCreditsQuery(db, { ...input, meter: "storage" }),
	]);
	return {
		tool_runs: Number(toolRuns[0]?.total ?? 0),
		background_work: Number(backgroundWork[0]?.total ?? 0),
		storage: Number(storage[0]?.total ?? 0),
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

/** Billing accounts whose period is live at `now`. */
export async function listBillingAccountsForMeterSettlement(
	db: DbClient,
	now: string,
): Promise<{ organizationId: string }[]> {
	const accounts = coreTable(db, schemaBillingAccounts);
	return db
		.select({ organizationId: accounts.organizationId })
		.from(accounts)
		.where(
			and(
				inArray(accounts.status, ["trial", "active"]),
				lte(accounts.periodStart, now),
				gt(accounts.periodEnd, now),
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
	const usage = await getOrgMeterUsage(db, {
		organizationId: input.organizationId,
		periodStart: account.periodStart,
		periodEnd: account.periodEnd,
	});
	const usedByMeter: Record<BillingMeterId, number> = {
		tool_runs: usage.toolRuns,
		background_work: usage.backgroundWorkStarts,
		storage: usage.storageBytes,
	};
	const chargedByMeter = await getChargedCreditsByMeter(db, {
		organizationId: input.organizationId,
		periodStart: account.periodStart,
	});
	const statements = [];
	let chargedCredits = 0;
	for (const meter of BILLING_METER_IDS) {
		const included = billingMeterIncluded(config[meter], usage.activeAgents);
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
				sourceRef: `meter:${meter}:settle:${account.periodStart}:${owed}`,
				periodStart: account.periodStart,
				periodEnd: account.periodEnd,
				credits: sql<number>`CAST(${delta} AS BIGINT)`,
				now: input.now,
				stripeEnvironment: account.stripeEnvironment ?? undefined,
			}),
		);
	}
	if (statements.length > 0)
		await db.batch(statements as unknown as Parameters<typeof db.batch>[0]);
	return { chargedCredits };
}
