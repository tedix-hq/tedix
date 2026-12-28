import { tediCallCosts } from "../../schema-pg/tables/tedis";
import {
	projects,
	workAttemptOutcomes,
	workAttempts,
	workAttemptUsageFacts,
	workItems,
} from "../../schema-pg/tables/work";
import type { RoutingPolicy } from "@tedix/api-contract/schemas/runner-routing";
import { MAX_SUBSCRIPTION_WINDOW_MINUTES } from "@tedix/api-contract/schemas/work-agent-sessions";
import {
	and,
	desc,
	eq,
	gte,
	isNotNull,
	like,
	lt,
	lte,
	notExists,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import {
	withinStatementBudget,
	withoutJit,
} from "../../core-store/statement-budget";
import type { DbQueryClient } from "../../query-client";
import { OWN_KEY_ATTEMPT_GATEWAY_ID } from "../billing/provider-key-spend";
import {
	allocateSubscriptionCosts,
	earliestPlanWindowStart,
} from "./subscription-costs";
import { checkedOutcomeCost } from "./observed-cost";

type AttemptPricing = RoutingPolicy["attemptPricing"];

type RunnerUsageInput = {
	orgId: string;
	from: string;
	to: string;
	hourly: boolean;
	/** Spend only needs the same usage groups, without project or unpriced details. */
	groupsDeadline?: number;
	/** Read only metered Bedrock groups of Attempts started in this UTC window, keeping the settlement cutoff. */
	bedrockWindow?: { from: string; to: string };
	attemptPricing?: AttemptPricing | Promise<AttemptPricing>;
	/** The caller's limit on concurrent reads of the request's connections. */
	limit?: <T>(read: () => Promise<T>) => Promise<T>;
	unpricedBefore?: { startedAt: string; attemptId: string };
};

const unpricedPageSize = 50;
const DAY_MS = 86_400_000;

type UsageGroup = {
	bucket: string;
	harness: string;
	model: string | null;
	basis: string | null;
	unpricedReason: string | null;
	runs: number;
	cacheRuns: number;
	cacheReadUsd: number | null;
	cacheWriteUsd: number | null;
	costUsd: number | null;
	creditBackedCostUsd: number | null;
	input: number | null;
	output: number | null;
	cached: number | null;
	cacheEligibleInput: number | null;
};
type UnpricedRun = {
	attemptId: string;
	workItemId: string;
	startedAt: string;
	harness: string;
	model: string | null;
	reason: string;
};
type ProjectUsage = {
	projectId: string | null;
	name: string | null;
	runs: number;
	unpricedRuns: number;
	costUsd: number | null;
};

/**
 * The report's two statements: usage groups, unpriced runs and projects of
 * the runs no plan paid for, and the plan runs that finished in a given time.
 *
 * Each statement unpacks a run's JSON once. The facts row is often stored
 * compressed, and Postgres unpacks the whole value again for every path read
 * from it, over a hundred per run here.
 * `offset(0)` keeps the planner from folding those reads back together.
 */
export function buildRunnerUsageQueries(
	db: DbQueryClient,
	input: Omit<RunnerUsageInput, "attemptPricing" | "limit">,
) {
	const attempts = workAttempts;
	const items = workItems;
	const outcomes = workAttemptOutcomes;
	const calls = tediCallCosts;
	// Postgres reads each Attempt's report fields from its narrow facts row,
	// not the ~13 KB metadata; a missing row falls back to the metadata. A new
	// metadata path read below must also be copied by work_attempt_usage_facts()
	// in a drizzle-pg migration, or Postgres reads it as missing.
	const factsOf = sql`${workAttemptUsageFacts.attemptId} = ${attempts.id}`;
	const usageMetadata = sql`coalesce(${workAttemptUsageFacts.facts}, work_attempt_usage_facts(${attempts.metadata})) - 'settlement'`;
	const settledRuns = (where: SQL | undefined) =>
		db
			.select({
				id: attempts.id,
				orgId: attempts.orgId,
				workItemId: attempts.workItemId,
				executorType: attempts.executorType,
				executorId: attempts.executorId,
				runId: attempts.runId,
				outcome: attempts.outcome,
				startedAt: attempts.startedAt,
				finishedAt: attempts.finishedAt,
				metadata: usageMetadata.as("metadata"),
				outcomeFacts: sql`${workAttemptUsageFacts.outcome}`.as("outcome_facts"),
			})
			.from(attempts)
			.leftJoin(workAttemptUsageFacts, factsOf)
			.where(where)
			.offset(0);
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
	const projectOf = and(
		eq(projects.orgId, items.orgId),
		eq(projects.id, items.projectId),
	);
	const report = db
		.$with("runner_usage_attempts")
		.as(settledRuns(startedInReport));
	const planAttemptsOf = (finished: { from: string; before?: string }) =>
		db
			.$with("plan_usage_attempts")
			.as(
				settledRuns(
					and(
						settledScope,
						gte(attempts.finishedAt, finished.from),
						finished.before
							? lt(attempts.finishedAt, finished.before)
							: undefined,
					),
				),
			);
	type PlanAttempts = ReturnType<typeof planAttemptsOf>;
	// The planner cannot hash or index-search this comparison, only filter by it.
	const filterOnly = (left: SQLWrapper, right: SQLWrapper) =>
		sql`CASE WHEN ${left} = ${right} THEN 1 END = 1`;
	// The ':' to ';' prefix range needs the same byte order as its index.
	const relayOf = (run: { id: SQLWrapper; executorType: SQLWrapper }) => {
		const base = sql`${OWN_KEY_ATTEMPT_GATEWAY_ID} || ':' || ${run.id}`;
		const logId = sql`${calls.gatewayLogId} COLLATE "C"`;
		return sql`${run.executorType} = 'external_agent'
			AND ${logId} >= (${base} || ':') AND ${logId} < (${base} || ';')`;
	};
	// Join exact native runs, never all calls on a Work Item (which can have retries).
	const pricedCall = sql<boolean>`(${calls.dataQuality} = 'ok' AND
		${calls.costBasis} IN ('gateway_reported', 'governed_estimate', 'legacy_estimate')
		AND coalesce(${calls.costReason}, '') <> 'tenant_paid'
		AND ${calls.estimatedCostUsd} >= 0)`;
	// Look up each run's receipts by key: an executor type reads one index range.
	const receiptCalls = (match: SQL) =>
		db
			.select({
				priced: pricedCall.as("priced"),
				costUsd: calls.estimatedCostUsd,
				billingReservationId: calls.billingReservationId,
				input: calls.inputTokens,
				output: calls.outputTokens,
				cached: calls.cacheReadTokens,
				model: calls.model,
			})
			.from(calls)
			.where(and(filterOnly(calls.orgId, report.orgId), match));
	const receiptCall = receiptCalls(
		sql`${report.executorType} = 'tedi'
			AND ${calls.runId} >= ${report.runId} AND ${calls.runId} <= ${report.runId}
			AND ${filterOnly(calls.tediId, report.executorId)}`,
	)
		.unionAll(receiptCalls(relayOf(report)))
		.as("receipt_call");
	const receipts = db
		.select({
			calls: sql<number>`count(*)`.as("receipt_calls"),
			costUsd:
				sql`CASE WHEN count(*) = count(*) FILTER (WHERE ${receiptCall.priced})
					THEN sum(${receiptCall.costUsd}) END`.as("receipt_cost_usd"),
			creditBackedCostUsd:
				sql`sum(CASE WHEN ${receiptCall.billingReservationId} IS NOT NULL
					THEN ${receiptCall.costUsd} END)`.as("receipt_credit_backed_cost"),
			input: sql`sum(${receiptCall.input})`.as("receipt_input"),
			output: sql`sum(${receiptCall.output})`.as("receipt_output"),
			cached: sql`sum(${receiptCall.cached})`.as("receipt_cached"),
			model: sql<
				string | null
			>`CASE WHEN count(DISTINCT ${receiptCall.model}) = 1
				THEN min(${receiptCall.model}) END`.as("receipt_model"),
		})
		.from(receiptCall)
		.as("receipts");
	const hasReceipt = sql`${receipts.calls} > 0`;
	// One run's outcome under its own table name, from the copy its trigger keeps
	// beside the usage facts, or from the full row when there is none. A metadata
	// key read below must also be kept by work_attempt_outcome_facts().
	const outcomeOf = (run: typeof report | PlanAttempts) =>
		sql`LATERAL (SELECT kept.value ->> 'tool' AS tool, kept.value ->> 'model' AS model,
			(kept.value ->> 'tokensIn')::bigint AS tokens_in,
			(kept.value ->> 'tokensOut')::bigint AS tokens_out,
			(kept.value ->> 'estimatedCostUsd')::double precision AS estimated_cost_usd,
			kept.value -> 'metadata' AS metadata
			FROM (SELECT coalesce(${run.outcomeFacts}, (
				SELECT work_attempt_outcome_facts(${outcomes.metadata}, ${outcomes.tool}, ${outcomes.model},
					${outcomes.tokensIn}, ${outcomes.tokensOut}, ${outcomes.estimatedCostUsd})
				FROM ${outcomes}
				WHERE ${outcomes.orgId} = ${run.orgId} AND ${outcomes.attemptId} = ${run.id}
					AND ${outcomes.workItemId} = ${run.workItemId}
			)) || '{}'::jsonb AS value OFFSET 0) AS kept
			WHERE kept.value IS NOT NULL
			OFFSET 0) AS ${outcomes}`;
	const usageOf = (a: typeof report | PlanAttempts) => {
		const recoveredMetrics = sql`(${outcomes.metadata} -> 'recoveredRunnerMetrics')`;
		const sample = sql`(${a.metadata} -> 'runnerMetrics')`;
		const recovered = sql`jsonb_typeof(${recoveredMetrics}) = 'object'`;
		const metric = (key: string) =>
			sql`coalesce(${recoveredMetrics} ->> ${key}::text, ${sample} ->> ${key}::text)`;
		const value = (metrics: SQL, ...path: string[]) => {
			const field = sql`jsonb_extract_path(${metrics}, ${sql.join(
				path.map((key) => sql`${key}::text`),
				sql`, `,
			)})`;
			return sql`CASE WHEN jsonb_typeof(${field}) = 'number' THEN (${field})::numeric END`;
		};
		// A recovered receipt replaces the heartbeat as a unit. Its missing
		// price or cache count must never inherit a partial sample's value.
		const metrics = sql`CASE WHEN ${recovered} THEN ${recoveredMetrics} ELSE ${sample} END`;
		const numeric = (...path: string[]) => value(metrics, ...path);
		const tokens = (key: string, flat: string, column: SQLWrapper) =>
			sql`coalesce(${numeric("usage", key)}, ${numeric(flat)},
				CASE WHEN NOT coalesce(${recovered}, false) THEN coalesce(${column}, ${value(sql`${outcomes.metadata}`, "usage", key)}) END)`;
		const metricBasis = sql`(${metrics}) ->> 'costBasis'`;
		const outcomeBasis = sql`CASE WHEN NOT coalesce(${recovered}, false) THEN ${outcomes.metadata} ->> 'costBasis' END`;
		const basis = sql`coalesce(nullif(${metricBasis}, 'unknown'), ${outcomeBasis})`;
		const estimate = (kind: "metered_rate" | "subscription_share") =>
			sql<
				number | null
			>`CASE WHEN ${metricBasis} = ${kind} AND ${numeric("estimatedCostUsd")} >= 0
				THEN ${numeric("estimatedCostUsd")}
				WHEN ${outcomeBasis} = ${kind} AND ${outcomes.estimatedCostUsd} >= 0
				THEN ${outcomes.estimatedCostUsd} END`;
		const noTurn = sql`${a.metadata} -> 'agentTurnStarted' IS NOT DISTINCT FROM 'false'::jsonb`;
		const nativeRun = sql`${a.executorType} = 'tedi' AND ${a.runId} IS NOT NULL`;
		const provider = sql<string | null>`coalesce(
		${a.metadata} #>> '{routing,modelProvider}',
		${a.metadata} #>> '{runnerTelemetry,provider}'
	)`;
		const planProvider = sql`${provider} IN ('codex', 'openai', 'claudeAgent', 'anthropic', 'claude-code')`;
		// Older settlement code could fall back to API prices on subscription runs.
		// A plan-route run without a cost basis (an expired one keeps only its last
		// usage sample) takes its share of the plan's observed movement.
		const subscription = sql`(NOT (${nativeRun}) AND
		(${basis} = 'subscription_share' OR
		(${a.metadata} #>> '{runnerCostBasis}' = 'subscription_share'
		AND (coalesce(${basis}, 'unknown') = 'unknown' OR ${planProvider})) OR
		(coalesce(${basis}, 'unknown') = 'unknown'
		AND ${a.metadata} #>> '{runnerCostBasis}' IS DISTINCT FROM 'metered_rate'
		AND ${planProvider})))`;
		const harness = sql<string>`coalesce(
		${metric("harness")},
		${a.metadata} #>> '{routing,executor}',
		${a.metadata} #>> '{runnerTelemetry,executor}',
		${metric("tool")},
		${a.metadata} #>> '{agentHarness}',
		${a.executorType}
	)`;
		const recordedModel = sql<
			string | null
		>`coalesce(${metric("modelId")}, ${outcomes.model},
		${a.metadata} #>> '{runnerTelemetry,model}',
		${a.metadata} #>> '{routing,model}',
		${a.metadata} #>> '{routing,configuredModel}')`;
		return {
			metric,
			runnerEstimate: estimate("metered_rate"),
			planEstimate: estimate("subscription_share"),
			noTurn,
			nativeRun,
			provider,
			subscription,
			harness,
			recordedModel,
			runnerInput: tokens("input", "tokensIn", outcomes.tokensIn),
			runnerOutput: tokens("output", "tokensOut", outcomes.tokensOut),
			cachedTokens: tokens(
				"cached",
				"cachedTokens",
				value(sql`${outcomes.metadata}`, "cachedTokens"),
			),
			planReceipt: (key: string) => sql`coalesce(
				nullif(${recoveredMetrics} -> ${key}::text, 'null'::jsonb),
				nullif(${sample} -> ${key}::text, 'null'::jsonb),
				${outcomes.metadata} -> ${key}::text)`,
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
		workOf,
	} = usageOf(report);
	const useRelay = sql`(${report.executorType} = 'external_agent' AND ${hasReceipt})`;
	const reported = (measured: SQL, receipt: SQLWrapper) =>
		sql`CASE WHEN ${useRelay} THEN ${receipt} ELSE coalesce(${measured}, ${receipt}) END`;
	// Spend enforcement keeps the original charge until a replacement receipt
	// exists. Analytics must not present an unverified tier as measured spend.
	const estimate =
		input.groupsDeadline === undefined
			? checkedOutcomeCost(runnerEstimate)
			: runnerEstimate;
	// Recovery replaces the entire split. Never borrow components from a prior estimate.
	const segments = sql`(CASE WHEN jsonb_typeof(${outcomes.metadata}->'recoveredRunnerMetrics') = 'object'
		THEN ${outcomes.metadata} #> '{recoveredRunnerMetrics,costTypeSegments}'
		ELSE ${outcomes.metadata}->'costTypeSegments' END)`;
	const component = (key: "cacheRead" | "cacheWrite") =>
		sql`CASE WHEN jsonb_typeof(${segments}->${key}::text) = 'number'
			THEN (${segments}->>${key}::text)::numeric END`;
	const confirmedNoTurn = sql`(${noTurn} AND NOT (${hasReceipt})
		AND ${runnerInput} IS NULL AND ${runnerOutput} IS NULL)`;
	const model = sql<
		string | null
	>`coalesce(${receipts.model}, ${recordedModel})`;
	const bedrockModel = input.bedrockWindow
		? or(like(model, "amazon-bedrock/%"), like(model, "%/amazon-bedrock/%"))
		: undefined;
	// Every run no plan paid for, with each value the three results share
	// worked out once.
	const measured = db.$with("runner_usage_measured").as(
		db
			.with(report)
			.select({
				attemptId: sql<string>`${report.id}`.as("attempt_id"),
				workItemId: sql<string>`${report.workItemId}`.as("work_item_id"),
				startedAt: sql<string>`${report.startedAt}`.as("started_at"),
				bucket: sql<string>`substr(${report.startedAt}, 1, ${bucketLength})`.as(
					"bucket",
				),
				harness: harness.as("harness"),
				model: model.as("model"),
				runnerCost:
					sql`CASE WHEN NOT coalesce(${useRelay}, false) THEN ${estimate} END`.as(
						"runner_cost",
					),
				receiptCost: receipts.costUsd,
				creditBackedCost: receipts.creditBackedCostUsd,
				confirmedNoTurn: sql<boolean>`${confirmedNoTurn}`.as(
					"confirmed_no_turn",
				),
				cacheRead: component("cacheRead").as("cache_read"),
				cacheWrite: component("cacheWrite").as("cache_write"),
				// A run whose agent never started is known to have used nothing.
				input:
					sql`CASE WHEN ${confirmedNoTurn} THEN 0 ELSE ${reported(runnerInput, receipts.input)} END`.as(
						"input",
					),
				output:
					sql`CASE WHEN ${confirmedNoTurn} THEN 0 ELSE ${reported(runnerOutput, receipts.output)} END`.as(
						"output",
					),
				cached: reported(cachedTokens, receipts.cached).as("cached"),
				missingCostReason: sql<string>`CASE
					WHEN ${hasReceipt} THEN 'provider_receipt_unpriced'
					WHEN ${runnerEstimate} IS NOT NULL THEN 'missing_request_usage'
					WHEN ${nativeRun} THEN 'missing_provider_receipt'
					WHEN ${runnerInput} IS NULL AND ${runnerOutput} IS NULL AND ${report.outcome} = 'expired' THEN 'expired_without_usage'
					WHEN ${runnerInput} IS NULL AND ${runnerOutput} IS NULL THEN 'missing_usage'
					WHEN ${model} IS NULL OR ${provider} IS NULL THEN 'missing_model_or_provider'
					ELSE coalesce(${metric("costReason")}, ${outcomes.metadata} #>> '{costReason}', 'pricing_details_unavailable')
				END`.as("missing_cost_reason"),
				projectId: sql<string | null>`${items.projectId}`.as("project_id"),
				projectName: sql<string | null>`${projects.name}`.as("project_name"),
			})
			.from(report)
			.leftJoin(sql`LATERAL ${receipts}`, sql`true`)
			.leftJoin(outcomeOf(report), sql`true`)
			.leftJoin(items, workOf)
			.leftJoin(projects, projectOf)
			.where(
				and(
					bedrockModel,
					or(
						sql`NOT coalesce(${subscription}, false)`,
						confirmedNoTurn,
						useRelay,
					),
				),
			)
			.offset(0),
	);
	const cost = sql`coalesce(${measured.runnerCost}, ${measured.receiptCost},
		CASE WHEN ${measured.confirmedNoTurn} THEN 0 END)`;
	const runs = db.$with("runner_usage_runs").as(
		db
			.with(measured)
			.select({
				attemptId: measured.attemptId,
				workItemId: measured.workItemId,
				startedAt: measured.startedAt,
				bucket: measured.bucket,
				harness: measured.harness,
				model: measured.model,
				cost: cost.as("cost"),
				basis: sql<
					string | null
				>`CASE WHEN ${measured.runnerCost} IS NOT NULL THEN 'metered_rate'
					WHEN ${measured.receiptCost} IS NOT NULL THEN 'provider_receipt'
					WHEN ${measured.confirmedNoTurn} THEN 'no_agent_turn' END`.as(
					"basis",
				),
				unpricedReason: sql<
					string | null
				>`CASE WHEN ${cost} IS NULL THEN ${measured.missingCostReason} END`.as(
					"unpriced_reason",
				),
				creditBackedCost: sql`CASE WHEN ${measured.runnerCost} IS NULL
					AND ${measured.receiptCost} IS NOT NULL THEN ${measured.creditBackedCost} END`.as(
					"credit_backed_cost",
				),
				hasSplit: sql<boolean>`(${measured.runnerCost} IS NOT NULL
					AND ${measured.cacheRead} >= 0 AND ${measured.cacheWrite} >= 0
					AND ${measured.cacheRead} + ${measured.cacheWrite} <= ${measured.runnerCost} + 0.000001)`.as(
					"has_split",
				),
				cacheRead: measured.cacheRead,
				cacheWrite: measured.cacheWrite,
				input: measured.input,
				output: measured.output,
				cached: measured.cached,
				projectId: measured.projectId,
				projectName: measured.projectName,
			})
			.from(measured),
	);
	const before = input.unpricedBefore;
	const groups = db
		.select({
			bucket: runs.bucket,
			harness: runs.harness,
			model: runs.model,
			basis: runs.basis,
			unpricedReason: runs.unpricedReason,
			runs: sql`count(*)`.as("runs"),
			cacheRuns: sql`count(*) FILTER (WHERE ${runs.hasSplit})`.as("cacheRuns"),
			cacheReadUsd:
				sql`sum(${runs.cacheRead}) FILTER (WHERE ${runs.hasSplit})`.as(
					"cacheReadUsd",
				),
			cacheWriteUsd:
				sql`sum(${runs.cacheWrite}) FILTER (WHERE ${runs.hasSplit})`.as(
					"cacheWriteUsd",
				),
			costUsd: sql`sum(${runs.cost})`.as("costUsd"),
			creditBackedCostUsd: sql`sum(${runs.creditBackedCost})`.as(
				"creditBackedCostUsd",
			),
			input: sql`sum(${runs.input})`.as("input"),
			output: sql`sum(${runs.output})`.as("output"),
			cached: sql`sum(${runs.cached})`.as("cached"),
			cacheEligibleInput:
				sql`sum(${runs.input}) FILTER (WHERE ${runs.cached} IS NOT NULL)`.as(
					"cacheEligibleInput",
				),
		})
		.from(runs)
		.groupBy(
			runs.bucket,
			runs.harness,
			runs.model,
			runs.basis,
			runs.unpricedReason,
		);
	const unpriced = db
		.select({
			attemptId: runs.attemptId,
			workItemId: runs.workItemId,
			startedAt: runs.startedAt,
			harness: runs.harness,
			model: runs.model,
			reason: runs.unpricedReason,
		})
		.from(runs)
		.where(
			and(
				isNotNull(runs.unpricedReason),
				before
					? or(
							lt(runs.startedAt, before.startedAt),
							and(
								eq(runs.startedAt, before.startedAt),
								lt(runs.attemptId, before.attemptId),
							),
						)
					: undefined,
			),
		)
		.orderBy(desc(runs.startedAt), desc(runs.attemptId))
		.limit(unpricedPageSize + 1);
	// One row per project, so the read stays bounded by the org's projects.
	const projectTotals = db
		.select({
			projectId: runs.projectId,
			name: runs.projectName,
			runs: sql`count(*)`.as("runs"),
			unpricedRuns: sql`count(*) FILTER (WHERE ${runs.cost} IS NULL)`.as(
				"unpricedRuns",
			),
			costUsd: sql`sum(${runs.cost})`.as("costUsd"),
		})
		.from(runs)
		.groupBy(runs.projectId, runs.projectName);
	const planRuns = (finished: { from: string; before?: string }) => {
		const planAttempts = planAttemptsOf(finished);
		const plan = usageOf(planAttempts);
		// Earlier runs only supply quota history. Relay receipts take precedence
		// over subscription usage for runs that started in the report, so only
		// those look their receipts up.
		const noReportRelay = sql`CASE WHEN ${planAttempts.executorType} = 'external_agent'
			AND ${planAttempts.startedAt} >= ${input.bedrockWindow?.from ?? input.from}
			${input.bedrockWindow ? sql`AND ${planAttempts.startedAt} < ${input.bedrockWindow.to}` : sql``}
			THEN ${notExists(
				db
					.select({ present: sql`1` })
					.from(calls)
					.where(
						and(
							filterOnly(calls.orgId, planAttempts.orgId),
							relayOf(planAttempts),
						),
					),
			)} ELSE true END`;
		return db
			.with(planAttempts)
			.select({
				attemptId: sql<string>`${planAttempts.id}`.as("attempt_id"),
				workItemId: sql<string>`${planAttempts.workItemId}`.as("work_item_id"),
				startedAt: sql<string>`${planAttempts.startedAt}`.as("started_at"),
				finishedAt: sql<string | null>`${planAttempts.finishedAt}`.as(
					"finished_at",
				),
				turnFinishedAt:
					sql`${planAttempts.metadata} #>> '{runnerTelemetry,finishedAt}'`.as(
						"subscription_turn_finished",
					),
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
				reading: plan.planReceipt("subscription").as("subscription_reading"),
				launch: plan.planReceipt("planUsageAtStart").as("subscription_launch"),
				settledCostUsd: plan.planEstimate
					.mapWith(Number)
					.as("subscription_settled_cost"),
				projectId: sql<string | null>`${items.projectId}`.as(
					"subscription_project_id",
				),
				projectName: sql<string | null>`${projects.name}`.as(
					"subscription_project_name",
				),
			})
			.from(planAttempts)
			.leftJoin(outcomeOf(planAttempts), sql`true`)
			.leftJoin(items, plan.workOf)
			.leftJoin(projects, projectOf)
			.where(
				and(
					plan.subscription,
					sql`NOT coalesce(${plan.noTurn} AND ${plan.runnerInput} IS NULL AND ${plan.runnerOutput} IS NULL, false)`,
					noReportRelay,
				),
			);
	};
	const rowsOf = <T>(query: SQLWrapper, columns: string[]) =>
		sql<string>`(SELECT coalesce(json_agg(r), '[]'::json)::text
			FROM (${query}) AS r(${sql.join(
				columns.map((column) => sql.identifier(column)),
				sql`, `,
			)}))`.mapWith((rows: string) => JSON.parse(rows) as T[]);
	return {
		runs: db
			.with(runs)
			.select({
				groups: rowsOf<UsageGroup>(groups, [
					"bucket",
					"harness",
					"model",
					"basis",
					"unpricedReason",
					"runs",
					"cacheRuns",
					"cacheReadUsd",
					"cacheWriteUsd",
					"costUsd",
					"creditBackedCostUsd",
					"input",
					"output",
					"cached",
					"cacheEligibleInput",
				]).as("usage_groups"),
				unpriced: rowsOf<UnpricedRun>(unpriced, [
					"attemptId",
					"workItemId",
					"startedAt",
					"harness",
					"model",
					"reason",
				]).as("usage_unpriced"),
				projects: rowsOf<ProjectUsage>(projectTotals, [
					"projectId",
					"name",
					"runs",
					"unpricedRuns",
					"costUsd",
				]).as("usage_projects"),
			})
			.from(sql`(SELECT 1) AS report`),
		planRuns,
	};
}

/** Settled runner usage grouped by UTC charge time for subscription costs and start time for other usage. */
export async function readRunnerUsage(
	db: DbQueryClient,
	input: RunnerUsageInput,
) {
	const queries = buildRunnerUsageQueries(db, input);
	const reportStart = Date.parse(input.from);
	const bucketLength = input.hourly ? 13 : 10;
	const before = input.unpricedBefore;
	const deadline = input.groupsDeadline;
	const limit = input.limit ?? ((run) => run());
	const read = async <T>(
		query: Parameters<typeof withinStatementBudget<T>>[1],
	): Promise<T[]> => {
		if (deadline === undefined)
			return limit(
				async () => (await db.batch([withoutJit(db), query]))[1] as T[],
			);
		const remaining = deadline - Date.now();
		if (remaining <= 0)
			throw new DOMException(
				"Runner usage read exceeded its budget",
				"TimeoutError",
			);
		return withinStatementBudget(db, query, remaining, { noJit: true });
	};
	// A run that expired can still get a reading in the next hours.
	const recentFrom = new Date(reportStart - DAY_MS).toISOString();
	const readPlanRuns = async () => {
		// Bedrock runs are metered, never plan-billed, so a Bedrock window skips them.
		if (input.bedrockWindow) return [];
		const recent = await read(queries.planRuns({ from: recentFrom }));
		// A quota step can use readings and tokens from the beginning of its cycle.
		// Only the cycles these runs were measured in reach the report, so read
		// back to the earliest of those instead of the longest cycle there can be.
		const historyStart = Math.max(
			earliestPlanWindowStart(recent),
			reportStart - MAX_SUBSCRIPTION_WINDOW_MINUTES * 60_000,
		);
		if (historyStart >= Date.parse(recentFrom)) return recent;
		const earlier = await read(
			queries.planRuns({
				from: new Date(historyStart).toISOString(),
				before: recentFrom,
			}),
		);
		return [...earlier, ...recent];
	};
	const reportRuns = read(queries.runs);
	// A read with a deadline gives each statement what the last one left.
	if (deadline !== undefined) await reportRuns;
	const [[report], subscriptionRuns] = await Promise.all([
		reportRuns,
		readPlanRuns(),
	]);
	const {
		groups = [],
		unpriced = [],
		projects: projectGroups = [],
	} = report ?? {};
	const { costs, planMovement } = allocateSubscriptionCosts(
		subscriptionRuns,
		input.from,
		input.to,
		await input.attemptPricing,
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
	const cache = new Map<
		string,
		{ model: string; runs: number; cacheReadUsd: number; cacheWriteUsd: number }
	>();
	const byGroup = new Map(
		groups.map(({ cacheRuns, cacheReadUsd, cacheWriteUsd, ...group }) => {
			if (
				group.model &&
				cacheRuns &&
				cacheReadUsd !== null &&
				cacheWriteUsd !== null
			) {
				const row = cache.get(group.model) ?? {
					model: group.model,
					runs: 0,
					cacheReadUsd: 0,
					cacheWriteUsd: 0,
				};
				row.runs += cacheRuns;
				row.cacheReadUsd += cacheReadUsd;
				row.cacheWriteUsd += cacheWriteUsd;
				cache.set(group.model, row);
			}
			return [key(group), group] as const;
		}),
	);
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
	const missing = new Map<string, number>();
	for (const group of byGroup.values()) {
		if (group.costUsd !== null) continue;
		const reason = group.unpricedReason ?? "pricing_details_unavailable";
		missing.set(reason, (missing.get(reason) ?? 0) + group.runs);
	}
	return {
		groups: [...byGroup.values()],
		cacheBreakdown: [...cache.values()].sort(
			(a, b) => b.cacheWriteUsd - a.cacheWriteUsd,
		),
		coverage: [...missing]
			.map(([reason, runs]) => ({ reason, runs }))
			.sort((a, b) => b.runs - a.runs),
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
