import {
	projects,
	tediCallCosts,
	workAttemptOutcomes,
	workAttempts,
	workAttemptUsageFacts,
	workItems,
} from "../../schema-pg/core";
import type { RoutingPolicy } from "@tedix/api-contract/schemas/runner-routing";
import { MAX_SUBSCRIPTION_WINDOW_MINUTES } from "@tedix/api-contract/schemas/work-agent-sessions";
import {
	and,
	desc,
	eq,
	gte,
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
import { allocateSubscriptionCosts } from "./subscription-costs";
import { checkedOutcomeCost } from "./observed-cost";

type RunnerUsageInput = {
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
};

const unpricedPageSize = 50;

/** The report's usage group, unpriced run, plan run and project statements. */
export function buildRunnerUsageQueries(
	db: DbQueryClient,
	input: Omit<RunnerUsageInput, "attemptPricing">,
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
	const usageMetadata = sql`coalesce(${workAttemptUsageFacts.facts}, work_attempt_usage_facts(${attempts.metadata}))`;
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
	// The ':' to ';' prefix range needs the same byte order as its index.
	const relayBase = sql`${OWN_KEY_ATTEMPT_GATEWAY_ID} || ':' || ${attempts.id}`;
	const relayLogId = sql`${calls.gatewayLogId} COLLATE "C"`;
	const runnerRelay = sql`${attempts.executorType} = 'external_agent'
		AND ${relayLogId} >= (${relayBase} || ':')
		AND ${relayLogId} < (${relayBase} || ';')`;
	// Each report Attempt appears once, carrying its receipt totals, so the
	// report never joins Attempts to an aggregate it would have to rescan.
	// The receipt keys are ranges and the other checks filters, so both stores
	// look up each Attempt's receipts by key instead of scanning the org's calls.
	const attemptsWithReceipts = (
		executorType: "tedi" | "external_agent",
		match: SQL,
	) => {
		return db
			.select({
				id: attempts.id,
				orgId: attempts.orgId,
				workItemId: attempts.workItemId,
				executorType: attempts.executorType,
				runId: attempts.runId,
				outcome: attempts.outcome,
				startedAt: attempts.startedAt,
				metadata: usageMetadata.as("metadata"),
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
			.leftJoin(workAttemptUsageFacts, factsOf)
			.leftJoin(calls, and(filterOnly(calls.orgId, attempts.orgId), match))
			.where(and(startedInReport, eq(attempts.executorType, executorType)))
			.groupBy(attempts.id, workAttemptUsageFacts.attemptId);
	};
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
			outcomeOf: and(
				eq(outcomes.orgId, a.orgId),
				eq(outcomes.workItemId, a.workItemId),
				eq(outcomes.attemptId, a.id),
			),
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
	// Spend enforcement keeps the original charge until a replacement receipt
	// exists. Analytics must not present an unverified tier as measured spend.
	const estimate =
		input.groupsDeadline === undefined
			? checkedOutcomeCost(runnerEstimate)
			: runnerEstimate;
	const runnerCost = sql`CASE WHEN NOT (${useRelay}) THEN ${estimate} END`;
	// Recovery replaces the entire split. Never borrow components from a prior estimate.
	const segments = sql`(CASE WHEN jsonb_typeof(${outcomes.metadata}->'recoveredRunnerMetrics') = 'object'
		THEN ${outcomes.metadata} #> '{recoveredRunnerMetrics,costTypeSegments}'
		ELSE ${outcomes.metadata}->'costTypeSegments' END)`;
	const component = (key: "cacheRead" | "cacheWrite") =>
		sql`CASE WHEN jsonb_typeof(${segments}->${key}::text) = 'number'
			THEN (${segments}->>${key}::text)::numeric END`;
	const read = component("cacheRead");
	const write = component("cacheWrite");
	const hasSplit = sql`${runnerCost} IS NOT NULL AND ${read} >= 0 AND ${write} >= 0
		AND ${read} + ${write} <= ${runnerCost} + 0.000001`;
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
		WHEN ${runnerEstimate} IS NOT NULL THEN 'missing_request_usage'
		WHEN ${nativeRun} THEN 'missing_provider_receipt'
		WHEN ${runnerInput} IS NULL AND ${runnerOutput} IS NULL AND ${report.outcome} = 'expired' THEN 'expired_without_usage'
		WHEN ${runnerInput} IS NULL AND ${runnerOutput} IS NULL THEN 'missing_usage'
		WHEN ${model} IS NULL OR ${provider} IS NULL THEN 'missing_model_or_provider'
		ELSE coalesce(${metric("costReason")}, ${outcomes.metadata} #>> '{costReason}', 'pricing_details_unavailable')
	END`;
	const unpricedReason = sql<
		string | null
	>`CASE WHEN ${cost} IS NULL THEN ${missingCostReason} END`;
	const plan = usageOf({ ...attempts, metadata: usageMetadata });
	const before = input.unpricedBefore;
	const planRunsQuery = () => {
		return db
			.select({
				attemptId: attempts.id,
				workItemId: attempts.workItemId,
				startedAt: attempts.startedAt,
				finishedAt: attempts.finishedAt,
				turnFinishedAt:
					sql`${usageMetadata} #>> '{runnerTelemetry,finishedAt}'`.as(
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
			.from(attempts)
			.leftJoin(workAttemptUsageFacts, factsOf)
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
			);
	};
	return [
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
				cacheRuns: sql<number>`count(*) FILTER (WHERE ${hasSplit})`
					.mapWith(Number)
					.as("usage_cache_runs"),
				cacheReadUsd: sql<
					number | null
				>`sum(${read}) FILTER (WHERE ${hasSplit})`
					.mapWith(Number)
					.as("usage_cache_read_usd"),
				cacheWriteUsd: sql<
					number | null
				>`sum(${write}) FILTER (WHERE ${hasSplit})`
					.mapWith(Number)
					.as("usage_cache_write_usd"),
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
		planRunsQuery(),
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
}

/** Settled runner usage grouped by UTC charge time for subscription costs and start time for other usage. */
export async function readRunnerUsage(
	db: DbQueryClient,
	input: RunnerUsageInput,
) {
	const [groupQuery, unpricedQuery, subscriptionQuery, projectQuery] =
		buildRunnerUsageQueries(db, input);
	const reportStart = Date.parse(input.from);
	const bucketLength = input.hourly ? 13 : 10;
	const before = input.unpricedBefore;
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
			? await db
					.batch([
						withoutJit(db),
						groupQuery,
						unpricedQuery,
						subscriptionQuery,
						projectQuery,
					])
					.then(([, ...rows]) => rows)
			: ([
					await withinStatementBudget(
						db,
						groupQuery,
						remainingBudget(deadline),
						{ noJit: true },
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
								{ noJit: true },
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
