import type { RoutingPolicy } from "@tedix/api-contract/schemas/runner-routing";
import { MAX_SUBSCRIPTION_WINDOW_MINUTES } from "@tedix/api-contract/schemas/work-agent-sessions";
import {
	and,
	desc,
	eq,
	gte,
	inArray,
	isNull,
	like,
	lt,
	lte,
	notExists,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, jsonType } from "../../core-store/dialect";
import { withinStatementBudget } from "../../core-store/statement-budget";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkItemKind,
	workAttemptOutcomes as d1WorkAttemptOutcomes,
	workAttempts as d1WorkAttempts,
	workEvents as d1WorkEvents,
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import {
	workBudgetEnvelopes as d1WorkBudgetEnvelopes,
	workBudgetReservations as d1WorkBudgetReservations,
} from "../../schema/work-factory";
import { projects as d1Projects } from "../../schema/projects";
import { tediCallCosts as d1TediCallCosts } from "../../schema/tedis";
import { OWN_KEY_ATTEMPT_GATEWAY_ID } from "../billing/provider-key-spend";
import { allocateSubscriptionCosts } from "./subscription-costs";

/** Post once when this settlement takes cumulative Work spend over the limit. */
export function buildWorkCostAlertComment(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		settleEventId: string;
		actualCostMicros: number;
		settledAt: string;
	},
) {
	const envelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const reservations = coreTable(db, d1WorkBudgetReservations);
	const events = coreTable(db, d1WorkEvents);
	const comments = coreTable(db, d1WorkItemComments);
	const total = sql`(SELECT SUM(r.consumed_micros) FROM ${reservations} r
		WHERE r.org_id=${p.orgId} AND r.envelope_id="work_budget_envelopes"."id"
		AND r.work_item_id=${p.workItemId} AND r.state='consumed')`;
	return db.insert(comments).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("comment_id"),
				orgId: envelopes.orgId,
				workItemId: envelopes.scopeId,
				authorType: sql<"system">`'system'`.as("author_type"),
				body: sql<string>`'Work cost exceeded its alert limit. Settled spend is $'
			|| ROUND(1.0 * ${total} / 1000000, 6)
			|| ' against a limit of $' || ROUND(1.0 * ${envelopes.limitMicros} / 1000000, 6)
			|| ' USD.'`.as("body"),
				createdAt: sql<string>`${p.settledAt}`.as("created_at"),
			})
			.from(envelopes)
			.where(
				and(
					eq(envelopes.orgId, p.orgId),
					eq(envelopes.scopeType, "work_item"),
					eq(envelopes.scopeId, p.workItemId),
					eq(envelopes.currency, "USD"),
					eq(envelopes.mode, "alert"),
					eq(envelopes.enabled, true),
					sql`${envelopes.limitMicros} > 0`,
					sql`${total} > ${envelopes.limitMicros} AND ${total} - ${p.actualCostMicros} <= ${envelopes.limitMicros}`,
					sql`EXISTS (SELECT 1 FROM ${events} e WHERE e.id=${p.settleEventId}
			AND e.org_id=${p.orgId} AND e.work_item_id=${p.workItemId}
			AND e.attempt_id=${p.attemptId})`,
				),
			),
	);
}

export function observedCostMicros(
	db: DbQueryClient,
	outcomes: typeof d1WorkAttemptOutcomes,
) {
	const costBasis = jsonRead(db, outcomes.metadata, ["costBasis"]);
	const actual = jsonRead(
		db,
		outcomes.metadata,
		["actualCostMicros"],
		"number",
	);
	return sql`CASE WHEN ${costBasis} IN ('metered_rate', 'subscription_share')
		THEN COALESCE(${actual}, ${outcomes.costMicros}, ROUND(${outcomes.estimatedCostUsd} * 1000000)) END`;
}

/**
 * What the finished runs of each Work Item cost together, for the Work list.
 * It sums the runner's estimate the way the Work item page does: a run that
 * reported none, or $0 on an unknown cost basis, is counted in `unreported`
 * and never added as $0, so a partial total can say it is partial.
 */
export async function sumWorkItemRunCosts(
	db: DbQueryClient,
	params: { orgId: string; workItemIds: string[] },
) {
	const totals = new Map<
		string,
		{ usd: number | null; runs: number; unreported: number }
	>();
	const ids = [...new Set(params.workItemIds)];
	if (!ids.length) return totals;
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const estimate = outcomes.estimatedCostUsd;
	const reported = sql`CASE WHEN ${estimate} < 0 THEN NULL
		WHEN ${estimate} = 0 AND ${jsonRead(db, outcomes.metadata, ["costBasis"])} = 'unknown' THEN NULL
		ELSE ${estimate} END`;
	// D1 binds at most 100 parameters; 90 IDs plus the org stay under it.
	const chunk = coreStore(db) === "postgres" ? ids.length : 90;
	for (let offset = 0; offset < ids.length; offset += chunk) {
		const rows = await db
			.select({
				workItemId: outcomes.workItemId,
				usd: sql<number | null>`SUM(${reported})`.as("run_cost_usd"),
				runs: sql<number>`COUNT(*)`.mapWith(Number).as("run_count"),
				reported: sql<number>`COUNT(${reported})`
					.mapWith(Number)
					.as("run_cost_reported"),
			})
			.from(outcomes)
			.where(
				and(
					eq(outcomes.orgId, params.orgId),
					inArray(outcomes.workItemId, ids.slice(offset, offset + chunk)),
				),
			)
			.groupBy(outcomes.workItemId);
		for (const row of rows) {
			const usd = row.usd === null ? null : Number(row.usd);
			totals.set(row.workItemId, {
				usd: row.reported > 0 && Number.isFinite(usd) ? usd : null,
				runs: row.runs,
				unreported: row.runs - row.reported,
			});
		}
	}
	return totals;
}

/** Settled runner usage grouped by UTC charge time for subscription costs and start time for other usage. */
export async function readRunnerUsage(
	db: DbQueryClient,
	input: {
		orgId: string;
		from: string;
		to: string;
		hourly: boolean;
		/** Spend only needs the same usage groups, without project or unpriced details. */
		groupsDeadline?: number;
		/** Read only metered Bedrock groups of Attempts started in this UTC window, keeping the settlement cutoff. */
		bedrockWindow?: { from: string; to: string };
		attemptPricing?: RoutingPolicy["attemptPricing"];
		unpricedBefore?: { startedAt: string; attemptId: string };
	},
) {
	const attempts = coreTable(db, d1WorkAttempts);
	const items = coreTable(db, d1WorkItems);
	const projects = coreTable(db, d1Projects);
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const calls = coreTable(db, d1TediCallCosts);
	const settledScope = and(
		eq(attempts.orgId, input.orgId),
		lt(attempts.startedAt, input.to),
		lte(attempts.finishedAt, input.to),
		or(
			eq(attempts.executorType, "external_agent"),
			eq(attempts.executorType, "tedi"),
		),
	);
	const startedInReport = and(
		settledScope,
		gte(attempts.startedAt, input.bedrockWindow?.from ?? input.from),
		input.bedrockWindow
			? lt(attempts.startedAt, input.bedrockWindow.to)
			: undefined,
	);
	const reportStart = Date.parse(input.from);
	// A quota step can use readings and tokens from the beginning of its cycle.
	const quotaHistoryStart = new Date(
		reportStart - MAX_SUBSCRIPTION_WINDOW_MINUTES * 60_000,
	).toISOString();
	const projectOf = and(
		eq(projects.orgId, items.orgId),
		eq(projects.id, items.projectId),
	);
	// Join exact native runs, never all calls on a Work Item (which can have retries).
	const pricedCall = sql`${calls.dataQuality} = 'ok' AND
		${calls.costBasis} IN ('gateway_reported', 'governed_estimate', 'legacy_estimate')
		AND coalesce(${calls.costReason}, '') <> 'tenant_paid'
		AND ${calls.estimatedCostUsd} >= 0`;
	// The planner cannot hash or index-search this comparison, only filter by it.
	const filterOnly = (left: SQLWrapper, right: SQLWrapper) =>
		sql`CASE WHEN ${left} = ${right} THEN 1 END = 1`;
	// The provider relay uses an exact Attempt prefix in its unique log id.
	const relayBase = sql`${OWN_KEY_ATTEMPT_GATEWAY_ID} || ':' || ${attempts.id}`;
	const runnerRelay = sql`${attempts.executorType} = 'external_agent'
		AND ${calls.gatewayLogId} >= (${relayBase} || ':')
		AND ${calls.gatewayLogId} < (${relayBase} || ';')`;
	// Each report Attempt appears once, carrying its receipt totals, so the
	// report never joins Attempts to an aggregate it would have to rescan.
	// The receipt keys are ranges and the other checks filters, so both stores
	// look up each Attempt's receipts by key instead of scanning the org's calls.
	const attemptsWithReceipts = (
		executorType: "tedi" | "external_agent",
		match: SQL,
	) =>
		db
			.select({
				id: attempts.id,
				orgId: attempts.orgId,
				workItemId: attempts.workItemId,
				executorType: attempts.executorType,
				runId: attempts.runId,
				outcome: attempts.outcome,
				startedAt: attempts.startedAt,
				metadata: attempts.metadata,
				receiptAttemptId: sql<string | null>`CASE WHEN COUNT(${calls.id}) > 0
					THEN ${attempts.id} END`.as("receipt_attempt_id"),
				receiptCostUsd: sql<
					number | null
				>`CASE WHEN COUNT(${calls.id}) = COUNT(CASE WHEN ${pricedCall} THEN 1 END)
					THEN SUM(${calls.estimatedCostUsd}) END`.as("receipt_cost_usd"),
				receiptCreditBackedCostUsd: sql<
					number | null
				>`SUM(CASE WHEN ${calls.billingReservationId} IS NOT NULL
					THEN ${calls.estimatedCostUsd} END)`.as("receipt_credit_backed_cost"),
				receiptInput: sql<number>`SUM(${calls.inputTokens})`.as(
					"receipt_input",
				),
				receiptOutput: sql<number>`SUM(${calls.outputTokens})`.as(
					"receipt_output",
				),
				receiptCached: sql<number>`SUM(${calls.cacheReadTokens})`.as(
					"receipt_cached",
				),
				receiptModel: sql<
					string | null
				>`CASE WHEN COUNT(DISTINCT ${calls.model}) = 1
					THEN MIN(${calls.model}) END`.as("receipt_model"),
			})
			.from(attempts)
			.leftJoin(calls, and(filterOnly(calls.orgId, attempts.orgId), match))
			.where(and(startedInReport, eq(attempts.executorType, executorType)))
			.groupBy(attempts.id);
	// The executor types are disjoint. Separate joins let each use its receipt key.
	const report = db.$with("runner_usage_attempts").as(
		attemptsWithReceipts(
			"tedi",
			sql`${calls.runId} >= ${attempts.runId} AND ${calls.runId} <= ${attempts.runId}
			AND ${filterOnly(calls.tediId, attempts.executorId)}`,
		).unionAll(attemptsWithReceipts("external_agent", runnerRelay)),
	);
	// Previous-window attempts still supply quota history. Only relay receipts
	// for attempts in the report window take precedence over subscription usage.
	const noReportRelay = notExists(
		db
			.select({ present: sql`1` })
			.from(calls)
			.where(
				and(
					filterOnly(calls.orgId, attempts.orgId),
					startedInReport,
					runnerRelay,
				),
			),
	);
	const usageOf = (
		a: Record<
			| "id"
			| "orgId"
			| "workItemId"
			| "executorType"
			| "runId"
			| "outcome"
			| "startedAt"
			| "metadata",
			SQLWrapper
		>,
	) => {
		const recoveredPath = ["recoveredRunnerMetrics"];
		const recovered = sql`${jsonType(db, outcomes.metadata, recoveredPath)} = 'object'`;
		const metric = (key: string) =>
			sql`coalesce(${jsonRead(db, outcomes.metadata, [...recoveredPath, key])},
			${jsonRead(db, a.metadata, ["runnerMetrics", key])})`;
		const numeric = (...path: string[]) =>
			sql`coalesce(${jsonRead(db, outcomes.metadata, [...recoveredPath, ...path], "number")},
			${jsonRead(db, a.metadata, ["runnerMetrics", ...path], "number")})`;
		const basis = metric("costBasis");
		const expiryCost = sql`CASE WHEN NOT coalesce(${recovered}, false)
		AND ${jsonRead(db, outcomes.metadata, ["costBasis"])} = 'metered_rate'
		AND ${outcomes.estimatedCostUsd} >= 0 THEN ${outcomes.estimatedCostUsd} END`;
		const runnerEstimate = sql`coalesce(CASE WHEN ${basis} = 'metered_rate'
		AND ${numeric("estimatedCostUsd")} >= 0 THEN ${numeric("estimatedCostUsd")} END,
		${expiryCost})`;
		const noTurnField = ["agentTurnStarted"];
		const noTurn = sql`${jsonType(db, a.metadata, noTurnField)} = 'boolean'
		AND ${jsonRead(db, a.metadata, noTurnField, "boolean")} = false`;
		const nativeRun = sql`${a.executorType} = 'tedi' AND ${a.runId} IS NOT NULL`;
		const provider = sql<string | null>`coalesce(
		${jsonRead(db, a.metadata, ["routing", "modelProvider"])},
		${jsonRead(db, a.metadata, ["runnerTelemetry", "provider"])}
	)`;
		const planProvider = sql`${provider} IN ('codex', 'openai', 'claudeAgent', 'anthropic', 'claude-code')`;
		// Older settlement code could fall back to API prices on subscription runs.
		// A plan-route run without a cost basis (an expired one keeps only its last
		// usage sample) takes its share of the plan's observed movement.
		const subscription = sql`(NOT (${nativeRun}) AND
		(${basis} = 'subscription_share' OR
		(${jsonRead(db, a.metadata, ["runnerCostBasis"])} = 'subscription_share'
		AND (coalesce(${basis}, 'unknown') = 'unknown' OR ${planProvider})) OR
		(coalesce(${basis}, 'unknown') = 'unknown' AND ${expiryCost} IS NULL
		AND ${planProvider})))`;
		const harness = sql<string>`coalesce(
		${metric("harness")},
		${jsonRead(db, a.metadata, ["routing", "executor"])},
		${jsonRead(db, a.metadata, ["runnerTelemetry", "executor"])},
		${metric("tool")},
		${jsonRead(db, a.metadata, ["agentHarness"])},
		${a.executorType}
	)`;
		const recordedModel = sql<
			string | null
		>`coalesce(${metric("modelId")}, ${outcomes.model},
		${jsonRead(db, a.metadata, ["runnerTelemetry", "model"])},
		${jsonRead(db, a.metadata, ["routing", "model"])},
		${jsonRead(db, a.metadata, ["routing", "configuredModel"])})`;
		return {
			metric,
			numeric,
			basis,
			runnerEstimate,
			noTurn,
			nativeRun,
			provider,
			subscription,
			harness,
			recordedModel,
			runnerInput: sql`coalesce(${numeric("usage", "input")}, ${numeric("tokensIn")})`,
			runnerOutput: sql`coalesce(${numeric("usage", "output")}, ${numeric("tokensOut")})`,
			cachedTokens: sql`coalesce(${numeric("usage", "cached")}, ${numeric("cachedTokens")})`,
			outcomeOf: and(eq(outcomes.orgId, a.orgId), eq(outcomes.attemptId, a.id)),
			workOf: and(eq(items.orgId, a.orgId), eq(items.id, a.workItemId)),
		};
	};
	const bucketLength = input.hourly ? 13 : 10;
	const {
		metric,
		runnerEstimate,
		noTurn,
		nativeRun,
		provider,
		subscription,
		harness,
		recordedModel,
		runnerInput,
		runnerOutput,
		cachedTokens,
		outcomeOf,
		workOf,
	} = usageOf(report);
	const other = sql`NOT coalesce(${subscription}, false)`;
	const bucket = sql<string>`substr(${report.startedAt}, 1, ${bucketLength})`;
	const useRelay = sql`${report.executorType} = 'external_agent' AND ${report.receiptAttemptId} IS NOT NULL`;
	const reportedCached = sql`CASE WHEN ${useRelay} THEN ${report.receiptCached}
		ELSE coalesce(${cachedTokens}, ${report.receiptCached}) END`;
	const runnerCost = sql`CASE WHEN NOT (${useRelay}) THEN ${runnerEstimate} END`;
	const confirmedNoTurn = sql`${noTurn} AND ${report.receiptAttemptId} IS NULL
		AND ${runnerInput} IS NULL AND ${runnerOutput} IS NULL`;
	const cost = sql`coalesce(${runnerCost}, ${report.receiptCostUsd},
		CASE WHEN ${confirmedNoTurn} THEN 0 END)`;
	const inputTokens = sql`CASE WHEN ${useRelay} THEN ${report.receiptInput} ELSE coalesce(${runnerInput}, ${report.receiptInput}) END`;
	const outputTokens = sql`CASE WHEN ${useRelay} THEN ${report.receiptOutput} ELSE coalesce(${runnerOutput}, ${report.receiptOutput}) END`;
	const model = sql<
		string | null
	>`coalesce(${report.receiptModel}, ${recordedModel})`;
	const bedrockModel = input.bedrockWindow
		? or(like(model, "amazon-bedrock/%"), like(model, "%/amazon-bedrock/%"))
		: undefined;
	const missingCostReason = sql<string>`CASE
		WHEN ${report.receiptAttemptId} IS NOT NULL THEN 'provider_receipt_unpriced'
		WHEN ${nativeRun} THEN 'missing_provider_receipt'
		WHEN ${runnerInput} IS NULL AND ${runnerOutput} IS NULL AND ${report.outcome} = 'expired' THEN 'expired_without_usage'
		WHEN ${runnerInput} IS NULL AND ${runnerOutput} IS NULL THEN 'missing_usage'
		WHEN ${model} IS NULL OR ${provider} IS NULL THEN 'missing_model_or_provider'
		ELSE coalesce(${metric("costReason")}, ${jsonRead(db, outcomes.metadata, ["costReason"])}, 'pricing_details_unavailable')
	END`;
	const unpricedReason = sql<
		string | null
	>`CASE WHEN ${cost} IS NULL THEN ${missingCostReason} END`;
	const plan = usageOf(attempts);
	const before = input.unpricedBefore;
	const unpricedPageSize = 50;
	const [groupQuery, unpricedQuery, subscriptionQuery, projectQuery] = [
		db
			.with(report)
			.select({
				bucket: bucket.as("usage_bucket"),
				harness: harness.as("usage_harness"),
				model: model.as("usage_model"),
				basis: sql<
					string | null
				>`CASE WHEN ${runnerCost} IS NOT NULL THEN 'metered_rate'
					WHEN ${report.receiptCostUsd} IS NOT NULL THEN 'provider_receipt'
					WHEN ${confirmedNoTurn} THEN 'no_agent_turn' END`.as("usage_basis"),
				unpricedReason: unpricedReason.as("usage_unpriced_reason"),
				runs: sql<number>`count(*)`.mapWith(Number).as("usage_runs"),
				costUsd: sql<number | null>`sum(${cost})`
					.mapWith(Number)
					.as("usage_cost_usd"),
				creditBackedCostUsd: sql<
					number | null
				>`sum(CASE WHEN ${runnerCost} IS NULL
					AND ${report.receiptCostUsd} IS NOT NULL THEN ${report.receiptCreditBackedCostUsd} END)`
					.mapWith(Number)
					.as("usage_credit_backed_cost_usd"),
				input: sql<number | null>`sum(${inputTokens})`
					.mapWith(Number)
					.as("usage_input"),
				output: sql<number | null>`sum(${outputTokens})`
					.mapWith(Number)
					.as("usage_output"),
				cached: sql<number | null>`sum(${reportedCached})`
					.mapWith(Number)
					.as("usage_cached"),
				cacheEligibleInput: sql<
					number | null
				>`sum(CASE WHEN ${reportedCached} IS NOT NULL THEN ${inputTokens} END)`
					.mapWith(Number)
					.as("usage_cache_eligible_input"),
			})
			.from(report)
			.leftJoin(outcomes, outcomeOf)
			.where(and(bedrockModel, or(other, sql`${confirmedNoTurn}`, useRelay)))
			.groupBy(
				sql.raw("usage_bucket"),
				sql.raw("usage_harness"),
				sql.raw("usage_model"),
				sql.raw("usage_basis"),
				sql.raw("usage_unpriced_reason"),
			),
		db
			.with(report)
			.select({
				attemptId: report.id,
				workItemId: report.workItemId,
				startedAt: report.startedAt,
				harness: harness.as("unpriced_harness"),
				model: model.as("unpriced_model"),
				reason: missingCostReason.as("unpriced_reason"),
			})
			.from(report)
			.leftJoin(outcomes, outcomeOf)
			.where(
				and(
					or(other, useRelay),
					sql`${cost} IS NULL`,
					before
						? or(
								lt(report.startedAt, before.startedAt),
								and(
									eq(report.startedAt, before.startedAt),
									lt(report.id, before.attemptId),
								),
							)
						: undefined,
				),
			)
			.orderBy(desc(report.startedAt), desc(report.id))
			.limit(unpricedPageSize + 1),
		db
			.select({
				attemptId: attempts.id,
				workItemId: attempts.workItemId,
				startedAt: attempts.startedAt,
				finishedAt: attempts.finishedAt,
				turnFinishedAt: jsonRead(db, attempts.metadata, [
					"runnerTelemetry",
					"finishedAt",
				]).as("subscription_turn_finished"),
				harness: plan.harness.as("subscription_harness"),
				model: plan.recordedModel.as("subscription_model"),
				provider: plan.provider.as("subscription_provider"),
				input: sql<number | null>`${plan.runnerInput}`
					.mapWith(Number)
					.as("subscription_input"),
				output: sql<number | null>`${plan.runnerOutput}`
					.mapWith(Number)
					.as("subscription_output"),
				cached: sql<number | null>`${plan.cachedTokens}`
					.mapWith(Number)
					.as("subscription_cached"),
				reading: jsonRead(
					db,
					attempts.metadata,
					["runnerMetrics", "subscription"],
					"json",
				).as("subscription_reading"),
				launch: jsonRead(
					db,
					attempts.metadata,
					["runnerMetrics", "planUsageAtStart"],
					"json",
				).as("subscription_launch"),
				settledCostUsd: sql<
					number | null
				>`CASE WHEN ${plan.basis} = 'subscription_share'
					AND ${plan.numeric("estimatedCostUsd")} >= 0 THEN ${plan.numeric("estimatedCostUsd")} END`
					.mapWith(Number)
					.as("subscription_settled_cost"),
				projectId: sql<string | null>`${items.projectId}`.as(
					"subscription_project_id",
				),
				projectName: sql<string | null>`${projects.name}`.as(
					"subscription_project_name",
				),
			})
			.from(attempts)
			.leftJoin(items, plan.workOf)
			.leftJoin(projects, projectOf)
			.leftJoin(outcomes, plan.outcomeOf)
			.where(
				and(
					settledScope,
					plan.subscription,
					noReportRelay,
					sql`NOT coalesce(${plan.noTurn} AND ${plan.runnerInput} IS NULL AND ${plan.runnerOutput} IS NULL, false)`,
					gte(attempts.finishedAt, quotaHistoryStart),
				),
			),
		// One row per project, so the read stays bounded by the org's projects.
		db
			.with(report)
			.select({
				projectId: sql<string | null>`${items.projectId}`.as(
					"project_usage_id",
				),
				name: sql<string | null>`${projects.name}`.as("project_usage_name"),
				runs: sql<number>`count(*)`.mapWith(Number).as("project_usage_runs"),
				unpricedRuns:
					sql<number>`sum(CASE WHEN ${cost} IS NULL THEN 1 ELSE 0 END)`
						.mapWith(Number)
						.as("project_usage_unpriced"),
				costUsd: sql<number | null>`sum(${cost})`
					.mapWith(Number)
					.as("project_usage_cost_usd"),
			})
			.from(report)
			.leftJoin(items, workOf)
			.leftJoin(projects, projectOf)
			.leftJoin(outcomes, outcomeOf)
			.where(or(other, sql`${confirmedNoTurn}`, useRelay))
			.groupBy(sql.raw("project_usage_id"), sql.raw("project_usage_name")),
	] as const;
	const deadline = input.groupsDeadline;
	const remainingBudget = (expiresAt: number) => {
		const ms = expiresAt - Date.now();
		if (ms <= 0)
			throw new DOMException(
				"Runner usage read exceeded its budget",
				"TimeoutError",
			);
		return ms;
	};
	const [groups, unpriced, subscriptionRuns, projectGroups] =
		deadline === undefined
			? await db.batch([
					groupQuery,
					unpricedQuery,
					subscriptionQuery,
					projectQuery,
				])
			: ([
					await withinStatementBudget(
						db,
						groupQuery,
						remainingBudget(deadline),
					),
					[] as Awaited<typeof unpricedQuery>,
					// Plan allocation scans the whole month and its quota history.
					// Bedrock runs are metered, never plan-billed, so a Bedrock window skips it.
					input.bedrockWindow
						? ([] as Awaited<typeof subscriptionQuery>)
						: await withinStatementBudget(
								db,
								subscriptionQuery,
								remainingBudget(deadline),
							),
					[],
				] as const);
	const { costs, planMovement } = allocateSubscriptionCosts(
		subscriptionRuns,
		input.from,
		input.to,
		input.attemptPricing,
	);
	const key = (
		row: Pick<
			(typeof groups)[number],
			"bucket" | "harness" | "model" | "basis" | "unpricedReason"
		>,
	) =>
		JSON.stringify([
			row.bucket,
			row.harness,
			row.model,
			row.basis,
			row.unpricedReason,
		]);
	const byGroup = new Map(groups.map((group) => [key(group), group]));
	const byProject = new Map(projectGroups.map((row) => [row.projectId, row]));
	const add = (a: number | null, b: number | null) =>
		a === null && b === null ? null : (a ?? 0) + (b ?? 0);
	for (const {
		attemptId,
		workItemId,
		startedAt,
		harness,
		model,
		input: tokensIn,
		output,
		cached,
		settledCostUsd,
		projectId,
		projectName,
	} of subscriptionRuns) {
		const allocation = costs.get(attemptId);
		if (
			allocation ? allocation.chargedAt < reportStart : startedAt < input.from
		)
			continue;
		const costUsd = allocation?.usd ?? settledCostUsd;
		const bucket = (
			allocation ? new Date(allocation.chargedAt).toISOString() : startedAt
		).slice(0, bucketLength);
		const basis = allocation
			? "subscription_share"
			: costUsd === null
				? null
				: "subscription_estimate";
		const missingPlanCostReason =
			(tokensIn ?? 0) + (output ?? 0) > 0
				? "no_subscription_allocation"
				: "missing_subscription_usage";
		const reason = costUsd === null ? missingPlanCostReason : null;
		const cacheEligibleInput = cached === null ? null : tokensIn;
		const groupKey = key({
			bucket,
			harness,
			model,
			basis,
			unpricedReason: reason,
		});
		const group = byGroup.get(groupKey);
		if (group) {
			group.runs++;
			group.costUsd = add(group.costUsd, costUsd);
			group.input = add(group.input, tokensIn);
			group.output = add(group.output, output);
			group.cached = add(group.cached, cached);
			group.cacheEligibleInput = add(
				group.cacheEligibleInput,
				cacheEligibleInput,
			);
		} else {
			byGroup.set(groupKey, {
				bucket,
				harness,
				model,
				basis,
				unpricedReason: reason,
				runs: 1,
				costUsd,
				creditBackedCostUsd: null,
				input: tokensIn,
				output,
				cached,
				cacheEligibleInput,
			});
		}
		if (deadline !== undefined) continue;
		const project = byProject.get(projectId);
		if (project) {
			project.runs++;
			project.costUsd = add(project.costUsd, costUsd);
			if (costUsd === null) project.unpricedRuns++;
		} else {
			byProject.set(projectId, {
				projectId,
				name: projectName,
				runs: 1,
				unpricedRuns: costUsd === null ? 1 : 0,
				costUsd,
			});
		}
		if (
			costUsd === null &&
			(!before ||
				startedAt < before.startedAt ||
				(startedAt === before.startedAt && attemptId < before.attemptId))
		)
			unpriced.push({
				attemptId,
				workItemId,
				startedAt,
				harness,
				model,
				reason: missingPlanCostReason,
			});
	}
	unpriced.sort(
		(a, b) =>
			b.startedAt.localeCompare(a.startedAt) ||
			b.attemptId.localeCompare(a.attemptId),
	);
	const lastUnpriced =
		unpriced.length > unpricedPageSize
			? unpriced[unpricedPageSize - 1]
			: undefined;
	return {
		groups: [...byGroup.values()],
		unpriced: unpriced.slice(0, unpricedPageSize),
		unpricedNextCursor: lastUnpriced && {
			to: input.to,
			startedAt: lastUnpriced.startedAt,
			attemptId: lastUnpriced.attemptId,
		},
		projects: [...byProject.values()].sort(
			(a, b) =>
				(b.costUsd ?? -1) - (a.costUsd ?? -1) ||
				b.runs - a.runs ||
				(a.name ?? "").localeCompare(b.name ?? ""),
		),
		planMovement,
	};
}

export async function listWorkOverEstimate(
	db: DbQueryClient,
	input: { orgId: string; from: string; to: string },
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const actual = observedCostMicros(db, outcomes);
	const expected = jsonRead(
		db,
		outcomes.metadata,
		["expectedCostUsd"],
		"number",
	);
	const actualUsd = sql<number>`SUM(${actual}) / 1000000.0`;
	const expectedUsd = sql<number>`SUM(${expected})`;
	return db
		.select({
			workItemId: outcomes.workItemId,
			actualUsd: actualUsd.mapWith(Number).as("over_actual_usd"),
			expectedUsd: expectedUsd.mapWith(Number).as("over_expected_usd"),
		})
		.from(outcomes)
		.where(
			and(
				eq(outcomes.orgId, input.orgId),
				gte(outcomes.finishedAt, input.from),
				lt(outcomes.finishedAt, input.to),
				sql`${actual} IS NOT NULL AND ${expected} > 0`,
			),
		)
		.groupBy(outcomes.workItemId)
		.having(sql`${actualUsd} > ${expectedUsd}`)
		.orderBy(desc(sql`${actualUsd} - ${expectedUsd}`), outcomes.workItemId)
		.limit(10);
}

export async function estimateObservedWorkCost(
	db: DbQueryClient,
	p: {
		orgId: string;
		workKind: WorkItemKind;
		tool: string;
		model: string;
		since: string;
	},
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const [row] = await db
		.select({
			expectedCostUsd: sql<
				number | null
			>`AVG(${observedCostMicros(db, outcomes)}) / 1000000.0`
				.mapWith(Number)
				.as("expected_cost_usd"),
		})
		.from(outcomes)
		.where(
			and(
				eq(outcomes.orgId, p.orgId),
				eq(outcomes.workKind, p.workKind),
				eq(outcomes.tool, p.tool),
				eq(outcomes.model, p.model),
				gte(outcomes.finishedAt, p.since),
			),
		);
	return row?.expectedCostUsd ?? null;
}

export async function summarizeWorkCostVariance(
	db: DbQueryClient,
	p: {
		orgId: string;
		projectId?: string;
		workKind?: WorkItemKind;
		since: string;
		until: string;
		limit?: number;
	},
) {
	const limit = Math.min(Math.max(Math.trunc(p.limit ?? 500), 1), 500);
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const envelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const actual = observedCostMicros(db, outcomes);
	const expected = jsonRead(
		db,
		outcomes.metadata,
		["expectedCostUsd"],
		"number",
	);
	const cohort = db.$with("cost_variance_attempts").as(
		db
			.select({
				workItemId: outcomes.workItemId,
				attemptId: outcomes.attemptId,
				workKind: outcomes.workKind,
				tool: outcomes.tool,
				model: outcomes.model,
				finishedAt: outcomes.finishedAt,
				actual: sql<number | null>`${actual}`.as("actual_micros"),
				expected: sql<number | null>`ROUND(${expected} * 1000000)`.as(
					"expected_micros",
				),
			})
			.from(outcomes)
			.where(
				and(
					eq(outcomes.orgId, p.orgId),
					gte(outcomes.finishedAt, p.since),
					lte(outcomes.finishedAt, p.until),
					p.projectId ? eq(outcomes.projectId, p.projectId) : undefined,
					p.workKind ? eq(outcomes.workKind, p.workKind) : undefined,
				),
			),
	);
	const paired = sql`${cohort.actual} IS NOT NULL AND ${cohort.expected} > 0`;
	const totalActual = sql`SUM(${cohort.actual})`;
	const totals = {
		attempts: sql<number>`COUNT(*)`.mapWith(Number).as("cost_attempts"),
		unpricedAttempts: sql<number>`COUNT(*) - COUNT(${cohort.actual})`
			.mapWith(Number)
			.as("cost_unpriced"),
		actualCostMicros: sql<number | null>`${totalActual}`
			.mapWith(Number)
			.as("cost_actual"),
		expectedCostMicros: sql<number | null>`SUM(${cohort.expected})`
			.mapWith(Number)
			.as("cost_expected"),
		variance: sql<
			number | null
		>`1.0 * SUM(CASE WHEN ${paired} THEN ${cohort.actual} END)
			/ NULLIF(SUM(CASE WHEN ${paired} THEN ${cohort.expected} END), 0)`
			.mapWith(Number)
			.as("cost_variance"),
	};
	const [byAgentAndModel, worstWorkItems, unpricedAttempts] = await db.batch([
		db
			.with(cohort)
			.select({
				workKind: cohort.workKind,
				agent: cohort.tool,
				model: cohort.model,
				...totals,
			})
			.from(cohort)
			.groupBy(cohort.workKind, cohort.tool, cohort.model)
			.orderBy(
				desc(totals.attempts),
				cohort.workKind,
				cohort.tool,
				cohort.model,
			)
			.limit(limit + 1),
		db
			.with(cohort)
			.select({
				workItemId: cohort.workItemId,
				...totals,
				alertLimitMicros: sql<number>`${envelopes.limitMicros}`
					.mapWith(Number)
					.as("cost_alert_limit"),
				overAlertMicros: sql<number>`${totalActual} - ${envelopes.limitMicros}`
					.mapWith(Number)
					.as("cost_over_limit"),
			})
			.from(cohort)
			.innerJoin(
				envelopes,
				and(
					eq(envelopes.orgId, p.orgId),
					eq(envelopes.scopeType, "work_item"),
					eq(envelopes.scopeId, cohort.workItemId),
					eq(envelopes.currency, "USD"),
					eq(envelopes.mode, "alert"),
					eq(envelopes.enabled, true),
					sql`${envelopes.limitMicros} > 0`,
				),
			)
			.groupBy(cohort.workItemId, envelopes.limitMicros)
			.having(sql`${totalActual} > ${envelopes.limitMicros}`)
			.orderBy(
				desc(sql`${totalActual} - ${envelopes.limitMicros}`),
				cohort.workItemId,
			)
			.limit(10),
		db
			.with(cohort)
			.select({
				workItemId: cohort.workItemId,
				attemptId: cohort.attemptId,
				workKind: cohort.workKind,
				agent: cohort.tool,
				model: cohort.model,
			})
			.from(cohort)
			.where(isNull(cohort.actual))
			.orderBy(desc(cohort.finishedAt), cohort.attemptId)
			.limit(51),
	]);
	return {
		since: p.since,
		until: p.until,
		byAgentAndModel: byAgentAndModel.slice(0, limit),
		byAgentAndModelTruncated: byAgentAndModel.length > limit,
		worstWorkItems,
		unpricedAttempts: unpricedAttempts.slice(0, 50),
		unpricedAttemptsTruncated: unpricedAttempts.length > 50,
	};
}
