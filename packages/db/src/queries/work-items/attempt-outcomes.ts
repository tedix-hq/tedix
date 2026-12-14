/**
 * The durable per-Attempt outcome record used by routing learning.
 *
 * Every settlement path that moves an Attempt to a terminal state — an
 * executor-settled result, an admission that reaps a timed-out lease, or the
 * standalone expiry sweep — appends `buildAttemptOutcomeInsert` to the same
 * D1 batch that flipped the Attempt. The insert-select is fenced to the exact
 * version, state and finished-at the batch writes, so a concurrent winner or
 * a no-op batch inserts nothing, and `uniq_work_attempt_outcome_attempt`
 * makes a repeated write harmless.
 *
 * The row denormalizes task features (kind, risk, size, tags, project, work
 * version), the settings the Attempt ran with (executor, tool, model, effort,
 * decider), usage (tokens, committed and estimated cost), wall time, and the
 * outcome. Failure provenance remains on the original Attempt.
 * `reworked_at` is stamped when a later Attempt is admitted on the same Work
 * Item — the rework-or-reopen signal.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { RoutingPolicy } from "@tedix/api-contract/schemas/runner-routing";
import type { TaskFeatures } from "@tedix/api-contract/schemas/task-features";
import { MAX_SUBSCRIPTION_WINDOW_MINUTES } from "@tedix/api-contract/schemas/work-agent-sessions";
import {
	and,
	desc,
	eq,
	exists,
	gte,
	inArray,
	isNull,
	lt,
	lte,
	ne,
	notExists,
	notInArray,
	or,
	sql,
	type SQL,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	booleanValue,
	coreStore,
	jsonRead,
	unixTime,
} from "../../core-store/dialect";
import {
	type WorkAttemptOutcome,
	type WorkAttemptOutcomeDecider,
	type WorkAttemptOutcomeRow,
	type WorkAttemptRuntimeState,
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
	workInteractions as d1WorkInteractions,
} from "../../schema/work-factory";
import { projects as d1Projects } from "../../schema/projects";
import { personalWorkFeedPredicate } from "./personal-feed";
import { allocateSubscriptionCosts } from "./subscription-costs";

/**
 * The exact terminal write this insert must follow. `version` is the Attempt
 * version the settling batch writes (`prior.version + 1` for an executor
 * settle, `timedOut.version + 1` for an expiry): the predicates match only
 * when THIS batch won the flip, never for a concurrent settler's row.
 */
export interface AttemptOutcomeInsertFence {
	attemptId: string;
	orgId: string;
	workItemId: string;
	version: number;
	runtimeState: WorkAttemptRuntimeState;
	outcome: WorkAttemptOutcome;
	finishedAt: string;
	/**
	 * Spend the settling executor reported, in micros. When absent the row
	 * takes the amount the batch charged the budget reservation
	 * (`consumed_micros`), which heartbeat commits already track.
	 */
	costMicros?: number | null;
}

export function buildAttemptOutcomeInsert(
	db: DbQueryClient,
	params: AttemptOutcomeInsertFence,
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const attempts = coreTable(db, d1WorkAttempts);
	const items = coreTable(db, d1WorkItems);
	const budgets = coreTable(db, d1WorkBudgetReservations);
	const envelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const committed =
		params.costMicros === undefined || params.costMicros === null
			? sql`NULL`
			: sql`${Math.max(0, Math.trunc(params.costMicros))}`;
	const fields = sql`'routing', ${jsonRead(db, attempts.metadata, ["routing"], "json")},
		'rateVersionIds', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "rateVersionIds"], "json")},
		'costBasis', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "costBasis"])},
		'usage', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "usage"], "json")},
		'cachedTokens', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "cachedTokens"], "number")},
		'reasoningTokens', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "reasoningTokens"], "number")},
		'cacheWriteTokens', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "cacheWriteTokens"], "number")},
		'tools', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "tools"], "json")},
		'subscription', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "subscription"], "json")},
		'expectedCostUsd', ${jsonRead(db, attempts.metadata, ["expectedCostUsd"], "number")},
		'expectedCostSource', ${jsonRead(db, attempts.metadata, ["expectedCostSource"])},
		'actualCostMicros', ${jsonRead(db, attempts.metadata, ["actualCostMicros"], "number")},
		'costVariance', ${jsonRead(db, attempts.metadata, ["costVariance"], "number")},
		'workLabels', ${jsonRead(db, attempts.metadata, ["workLabels"], "json")}`;
	return db
		.insert(outcomes)
		.select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("wao_id"),
					orgId: attempts.orgId,
					workItemId: attempts.workItemId,
					attemptId: attempts.id,
					admissionId: attempts.admissionId,
					attemptNumber: attempts.attemptNumber,
					workKind: items.workKind,
					riskLevel: items.riskLevel,
					projectId: items.projectId,
					size: jsonRead(db, items.metadata, ["size"]).as("wao_size"),
					tags: sql<
						string[] | null
					>`${jsonRead(db, items.metadata, ["tags"], "json")}`.as("wao_tags"),
					workItemVersion: sql<
						number | null
					>`${jsonRead(db, attempts.metadata, ["dispatchVersion"], "number")}`.as(
						"wao_work_version",
					),
					executorType: attempts.executorType,
					executorId: attempts.executorId,
					tool: sql<string>`COALESCE(${jsonRead(db, attempts.metadata, ["routing", "executor"])}, ${jsonRead(db, attempts.metadata, ["runnerMetrics", "harness"])}, ${jsonRead(db, attempts.metadata, ["runnerTelemetry", "executor"])}, ${jsonRead(db, attempts.metadata, ["runnerMetrics", "tool"])}, ${attempts.executorType})`.as(
						"wao_tool",
					),
					model: sql<
						string | null
					>`COALESCE(${jsonRead(db, attempts.metadata, ["runnerMetrics", "modelId"])}, ${jsonRead(db, attempts.metadata, ["runnerTelemetry", "model"])}, ${jsonRead(db, attempts.metadata, ["routing", "model"])}, ${jsonRead(db, attempts.metadata, ["routing", "configuredModel"])})`.as(
						"wao_model",
					),
					effort: sql<
						string | null
					>`COALESCE(${jsonRead(db, attempts.metadata, ["runnerMetrics", "effort"])}, ${jsonRead(db, attempts.metadata, ["routing", "effort"])}, ${jsonRead(db, attempts.metadata, ["runnerTelemetry", "reasoningEffort"])})`.as(
						"wao_effort",
					),
					// Which mechanism picked these settings: an exploration draw
					// (by the rules or after Clef's pick), then a Clef choice that
					// did not fall back to the rules, then the routing rules.
					decider:
						sql<WorkAttemptOutcomeDecider | null>`CASE WHEN ${jsonRead(db, attempts.metadata, ["routing", "exploration"])} IS NOT NULL OR ${jsonRead(db, attempts.metadata, ["routing", "clef", "exploration"])} IS NOT NULL THEN 'explore' WHEN ${jsonRead(db, attempts.metadata, ["routing", "clef"])} IS NOT NULL AND ${jsonRead(db, attempts.metadata, ["routing", "clef", "fallbackReason"])} IS NULL THEN 'clef' WHEN ${jsonRead(db, attempts.metadata, ["routing"])} IS NOT NULL THEN 'rules' END`.as(
							"wao_decider",
						),
					tokensIn: sql<
						number | null
					>`${jsonRead(db, attempts.metadata, ["runnerMetrics", "tokensIn"], "number")}`.as(
						"wao_tokens_in",
					),
					tokensOut: sql<
						number | null
					>`${jsonRead(db, attempts.metadata, ["runnerMetrics", "tokensOut"], "number")}`.as(
						"wao_tokens_out",
					),
					costMicros: sql<
						number | null
					>`COALESCE(${committed}, (SELECT SUM(committed_budget.consumed_micros) FROM ${budgets} AS committed_budget JOIN ${envelopes} e ON e.org_id=committed_budget.org_id AND e.id=committed_budget.envelope_id AND e.mode='stop' WHERE committed_budget.org_id=${attempts.orgId} AND committed_budget.work_item_id=${attempts.workItemId} AND committed_budget.admission_id=${attempts.admissionId}))`.as(
						"wao_cost_micros",
					),
					estimatedCostUsd: sql<
						number | null
					>`${jsonRead(db, attempts.metadata, ["runnerMetrics", "estimatedCostUsd"], "number")}`.as(
						"wao_estimated_cost_usd",
					),
					startedAt: attempts.startedAt,
					finishedAt: attempts.finishedAt,
					wallTimeMs:
						sql<number>`(${unixTime(db, attempts.finishedAt)} - ${unixTime(db, attempts.startedAt)}) * 1000`.as(
							"wao_wall_time_ms",
						),
					outcome: sql<WorkAttemptOutcome>`${attempts.outcome}`.as(
						"wao_outcome",
					),
					metadata: sql<Record<string, JsonValue>>`${
						coreStore(db) === "postgres"
							? sql`jsonb_build_object(${fields})`
							: sql`json_object(${fields})`
					}`.as("wao_metadata"),
				})
				.from(attempts)
				.innerJoin(
					items,
					and(
						eq(items.orgId, attempts.orgId),
						eq(items.id, attempts.workItemId),
					),
				)
				.where(
					and(
						eq(attempts.id, params.attemptId),
						eq(attempts.orgId, params.orgId),
						eq(attempts.workItemId, params.workItemId),
						eq(attempts.version, params.version),
						eq(attempts.runtimeState, params.runtimeState),
						eq(attempts.finishedAt, params.finishedAt),
						eq(attempts.outcome, params.outcome),
					),
				),
		)
		.onConflictDoNothing();
}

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

function observedCostMicros(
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
		attemptPricing?: RoutingPolicy["attemptPricing"];
	},
) {
	const attempts = coreTable(db, d1WorkAttempts);
	const items = coreTable(db, d1WorkItems);
	const projects = coreTable(db, d1Projects);
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const metric = (key: string) =>
		jsonRead(db, attempts.metadata, ["runnerMetrics", key]);
	const numeric = (...path: string[]) =>
		jsonRead(db, attempts.metadata, ["runnerMetrics", ...path], "number");
	const basis = metric("costBasis");
	// An expired Attempt row is immutable, so the expiry pricing job stores the
	// price of its last usage sample on the outcome row instead.
	const expiryCost = sql`CASE WHEN ${jsonRead(db, outcomes.metadata, ["costBasis"])} = 'metered_rate'
		AND ${outcomes.estimatedCostUsd} >= 0 THEN ${outcomes.estimatedCostUsd} END`;
	const cost = sql`coalesce(CASE WHEN ${basis} = 'metered_rate'
		AND ${numeric("estimatedCostUsd")} >= 0 THEN ${numeric("estimatedCostUsd")} END,
		${expiryCost})`;
	const provider = sql<string | null>`coalesce(
		${jsonRead(db, attempts.metadata, ["routing", "modelProvider"])},
		${jsonRead(db, attempts.metadata, ["runnerTelemetry", "provider"])}
	)`;
	const planProvider = sql`${provider} IN ('codex', 'openai', 'claudeAgent', 'anthropic', 'claude-code')`;
	// Older settlement code could fall back to API prices on subscription runs.
	// A plan-route run without a cost basis (an expired one keeps only its last
	// usage sample) takes its share of the plan's observed movement.
	const subscription = sql`(${basis} = 'subscription_share' OR
		(${jsonRead(db, attempts.metadata, ["runnerCostBasis"])} = 'subscription_share'
		AND (coalesce(${basis}, 'unknown') = 'unknown' OR ${planProvider})) OR
		(coalesce(${basis}, 'unknown') = 'unknown' AND ${expiryCost} IS NULL
		AND ${planProvider}))`;
	const other = sql`NOT coalesce(${subscription}, false)`;
	const inputTokens = sql`coalesce(${numeric("usage", "input")}, ${numeric("tokensIn")})`;
	const outputTokens = sql`coalesce(${numeric("usage", "output")}, ${numeric("tokensOut")})`;
	const cachedTokens = sql`coalesce(${numeric("usage", "cached")}, ${numeric("cachedTokens")})`;
	const bucketLength = input.hourly ? 13 : 10;
	const bucket = sql<string>`substr(${attempts.startedAt}, 1, ${bucketLength})`;
	const harness = sql<string>`coalesce(
		${metric("harness")},
		${jsonRead(db, attempts.metadata, ["routing", "executor"])},
		${jsonRead(db, attempts.metadata, ["runnerTelemetry", "executor"])},
		${metric("tool")},
		${attempts.executorType}
	)`;
	const model = sql<string | null>`${metric("modelId")}`;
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
		gte(attempts.startedAt, input.from),
	);
	const reportStart = Date.parse(input.from);
	// A quota step can use readings and tokens from the beginning of its cycle.
	const quotaHistoryStart = new Date(
		reportStart - MAX_SUBSCRIPTION_WINDOW_MINUTES * 60_000,
	).toISOString();
	const workOf = and(
		eq(items.orgId, attempts.orgId),
		eq(items.id, attempts.workItemId),
	);
	const projectOf = and(
		eq(projects.orgId, items.orgId),
		eq(projects.id, items.projectId),
	);
	const outcomeOf = and(
		eq(outcomes.orgId, attempts.orgId),
		eq(outcomes.attemptId, attempts.id),
	);
	const [groups, unpriced, subscriptionRuns, projectGroups] = await db.batch([
		db
			.select({
				bucket: bucket.as("usage_bucket"),
				harness: harness.as("usage_harness"),
				model: model.as("usage_model"),
				basis: sql<
					string | null
				>`CASE WHEN ${cost} IS NOT NULL THEN 'metered_rate' END`.as(
					"usage_basis",
				),
				runs: sql<number>`count(*)`.mapWith(Number).as("usage_runs"),
				costUsd: sql<number | null>`sum(${cost})`
					.mapWith(Number)
					.as("usage_cost_usd"),
				input: sql<number | null>`sum(${inputTokens})`
					.mapWith(Number)
					.as("usage_input"),
				output: sql<number | null>`sum(${outputTokens})`
					.mapWith(Number)
					.as("usage_output"),
				cached: sql<number | null>`sum(${cachedTokens})`
					.mapWith(Number)
					.as("usage_cached"),
				cacheEligibleInput: sql<
					number | null
				>`sum(CASE WHEN ${cachedTokens} IS NOT NULL THEN ${inputTokens} END)`
					.mapWith(Number)
					.as("usage_cache_eligible_input"),
			})
			.from(attempts)
			.leftJoin(outcomes, outcomeOf)
			.where(and(startedInReport, other))
			.groupBy(
				sql.raw("usage_bucket"),
				sql.raw("usage_harness"),
				sql.raw("usage_model"),
				sql.raw("usage_basis"),
			),
		db
			.select({
				attemptId: attempts.id,
				workItemId: attempts.workItemId,
				startedAt: attempts.startedAt,
				harness: harness.as("unpriced_harness"),
				model: model.as("unpriced_model"),
			})
			.from(attempts)
			.leftJoin(outcomes, outcomeOf)
			.where(and(startedInReport, other, sql`${cost} IS NULL`))
			.orderBy(desc(attempts.startedAt), desc(attempts.id))
			.limit(50),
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
				harness: harness.as("subscription_harness"),
				model: model.as("subscription_model"),
				provider: provider.as("subscription_provider"),
				input: sql<number | null>`${inputTokens}`
					.mapWith(Number)
					.as("subscription_input"),
				output: sql<number | null>`${outputTokens}`
					.mapWith(Number)
					.as("subscription_output"),
				cached: sql<number | null>`${cachedTokens}`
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
				>`CASE WHEN ${basis} = 'subscription_share'
					AND ${numeric("estimatedCostUsd")} >= 0 THEN ${numeric("estimatedCostUsd")} END`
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
			.leftJoin(items, workOf)
			.leftJoin(projects, projectOf)
			.leftJoin(outcomes, outcomeOf)
			.where(
				and(
					settledScope,
					subscription,
					gte(attempts.finishedAt, quotaHistoryStart),
				),
			),
		// One row per project, so the read stays bounded by the org's projects.
		db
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
			.from(attempts)
			.leftJoin(items, workOf)
			.leftJoin(projects, projectOf)
			.leftJoin(outcomes, outcomeOf)
			.where(and(startedInReport, other))
			.groupBy(sql.raw("project_usage_id"), sql.raw("project_usage_name")),
	]);
	const { costs, planMovement } = allocateSubscriptionCosts(
		subscriptionRuns,
		input.from,
		input.to,
		input.attemptPricing,
	);
	const key = (
		row: Pick<
			(typeof groups)[number],
			"bucket" | "harness" | "model" | "basis"
		>,
	) => JSON.stringify([row.bucket, row.harness, row.model, row.basis]);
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
		projectId,
		projectName,
	} of subscriptionRuns) {
		const allocation = costs.get(attemptId);
		if (
			allocation ? allocation.chargedAt < reportStart : startedAt < input.from
		)
			continue;
		const costUsd = allocation?.usd ?? null;
		const bucket = (
			allocation ? new Date(allocation.chargedAt).toISOString() : startedAt
		).slice(0, bucketLength);
		const basis = costUsd === null ? null : "subscription_share";
		const cacheEligibleInput = cached === null ? null : tokensIn;
		const groupKey = key({ bucket, harness, model, basis });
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
				runs: 1,
				costUsd,
				input: tokensIn,
				output,
				cached,
				cacheEligibleInput,
			});
		}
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
		if (costUsd === null)
			unpriced.push({ attemptId, workItemId, startedAt, harness, model });
	}
	unpriced.sort(
		(a, b) =>
			b.startedAt.localeCompare(a.startedAt) ||
			b.attemptId.localeCompare(a.attemptId),
	);
	return {
		groups: [...byGroup.values()],
		unpriced: unpriced.slice(0, 50),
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
			.limit(p.limit ?? 500),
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
		byAgentAndModel,
		worstWorkItems,
		unpricedAttempts: unpricedAttempts.slice(0, 50),
		unpricedAttemptsTruncated: unpricedAttempts.length > 50,
	};
}

/**
 * Stamp `reworked_at` on the Work Item's earlier outcome rows when a fresh
 * Attempt is admitted. The EXISTS fence binds the mark to the insert this
 * batch performs: a refused admission leaves every row untouched, and the
 * `reworked_at IS NULL` guard keeps each row's stamp at the admission of its
 * first successor.
 */
export function buildMarkAttemptOutcomesReworked(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		at: string;
	},
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const attempts = coreTable(db, d1WorkAttempts);
	return db
		.update(outcomes)
		.set({ reworkedAt: params.at })
		.where(
			and(
				eq(outcomes.orgId, params.orgId),
				eq(outcomes.workItemId, params.workItemId),
				ne(outcomes.attemptId, params.attemptId),
				isNull(outcomes.reworkedAt),
				sql`EXISTS (SELECT 1 FROM ${attempts} AS admitted_attempt WHERE admitted_attempt.id=${params.attemptId} AND admitted_attempt.org_id=${outcomes.orgId} AND admitted_attempt.work_item_id=${outcomes.workItemId})`,
			),
		);
}

export interface WorkAttemptOutcomeSummaryRow {
	workKind: WorkItemKind;
	/** Never null in rows the settlement builder writes; nullable column. */
	tool: string | null;
	model: string | null;
	effort: string | null;
	attempts: number;
	succeeded: number;
	landedUnverified: number;
	waitingOnUser: number;
	failed: number;
	rejected: number;
	cancelled: number;
	expired: number;
	reworked: number;
	decidedByClef: number;
	decidedByRules: number;
	decidedByExplore: number;
	tokensIn: number;
	tokensOut: number;
	/** Committed or runner-estimated spend over every settled Attempt. */
	costMicros: number;
	/** `succeeded / attempts`. */
	successRate: number;
	/** `(succeeded + landed_unverified) / attempts`. */
	landedRate: number;
	/** Share of rows a later Attempt marked reworked. */
	reworkRate: number;
	/** Reported spend over succeeded Attempts divided by their count. */
	costPerSuccessMicros: number | null;
	/** Wall time over succeeded Attempts divided by their count. */
	timePerSuccessMs: number | null;
	/** Succeeded and never reworked by a later Attempt. */
	verified: number;
	/** Attempts weighted by recency: full inside `recentSince`, `olderWeight` before. */
	weightedAttempts: number;
	/** Verified successes weighted by recency. */
	weightedVerified: number;
	/** Attempts whose spend was reported. */
	pricedAttempts: number;
	/** Mean Attempt number of succeeded Attempts: 1 means first try. */
	roundsPerSuccess: number | null;
	/** Attempts that ended waiting on a person, per Work Item they touched. */
	personAsks: number;
	personAskAttempts: number;
}

export interface WorkAttemptOutcomeSummary<Row = WorkAttemptOutcomeSummaryRow> {
	observedAt: string;
	rows: Row[];
	projectCosts?: {
		projectId: string | null;
		costPerCompletedItemUsd: number | null;
	}[];
}

export interface WorkAttemptOutcomeReportRow extends WorkAttemptOutcomeSummaryRow {
	personWaitSamples: number;
	averagePersonWaitSeconds: number | null;
}

/**
 * Win rate, cost per success and time per success per org x task kind x
 * (tool, model, effort). Cost prefers committed micros and falls back to the
 * runner-estimated USD figure; a bucket with no succeeded Attempt reports
 * null for its per-success rates rather than zero.
 */
export async function summarizeWorkAttemptOutcomes(
	db: DbQueryClient,
	params: {
		orgId: string;
		projectId?: string;
		workKind?: WorkItemKind;
		viewerUserId?: string;
		riskLevel?: WorkAttemptOutcomeRow["riskLevel"];
		size?: string;
		tools?: readonly string[];
		startedSince?: string;
		policyRevision?: number;
		headroomAbove?: number;
		headroomAtMost?: number;
		/** Omit lease expiries and failures attributed to the runner or Tedix. */
		excludeInfrastructure?: boolean;
		since?: string;
		until?: string;
		/** Attempts finished since then count in full in the weighted columns. */
		recentSince?: string;
		/** Weight of Attempts finished before `recentSince`. Default 0.5. */
		olderWeight?: number;
		limit?: number;
		includeReportMetrics?: boolean;
		includeProjectCosts?: boolean;
	},
): Promise<WorkAttemptOutcomeSummary<WorkAttemptOutcomeReportRow>> {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const interactions = coreTable(db, d1WorkInteractions);
	const limit = Math.min(Math.max(Math.trunc(params.limit ?? 500), 1), 1000);
	const reportedCostMicros = sql`COALESCE(${outcomes.costMicros}, ${outcomes.estimatedCostUsd} * 1000000)`;
	const headroom = jsonRead(
		db,
		outcomes.metadata,
		["routing", "headroom"],
		"number",
	);
	const weight = params.recentSince
		? sql`(case when ${outcomes.finishedAt} >= ${params.recentSince} then 1.0 else ${params.olderWeight ?? 0.5} end)`
		: sql`1.0`;
	const verified = sql`(${outcomes.outcome}='succeeded' and ${outcomes.reworkedAt} is null)`;
	// Historical outcome rows omit failure provenance. Read the original Attempt.
	const infrastructureFailure = db
		.select({ one: sql`1` })
		.from(attempts)
		.where(
			and(
				eq(attempts.id, outcomes.attemptId),
				eq(attempts.orgId, outcomes.orgId),
				eq(attempts.workItemId, outcomes.workItemId),
				or(
					inArray(jsonRead(db, attempts.metadata, ["failureSource"]), [
						"runner",
						"tedix",
					]),
					eq(
						jsonRead(db, attempts.metadata, ["agentTurnStarted"], "boolean"),
						booleanValue(db, false),
					),
				),
			),
		);
	// Assign a request to the Attempt in progress when it was created. Its
	// resolution may come later, including after a waiting Attempt settles.
	const waitSeconds = sql`${unixTime(db, interactions.resolvedAt)} - ${unixTime(db, interactions.createdAt)}`;
	const personRequests = (aggregate: SQL) =>
		db.select({ value: aggregate }).from(interactions).where(sql`
				${interactions.orgId} = ${outcomes.orgId}
				and ${interactions.workItemId} = ${outcomes.workItemId}
				and ${interactions.targetType} = 'user'
				and ${interactions.kind} in ('question', 'input', 'handoff')
				and ${interactions.status} = 'resolved'
				and ${interactions.resolvedAt} >= ${interactions.createdAt}
				and ${interactions.createdAt} >= ${outcomes.startedAt}
				and ${interactions.createdAt} < ${outcomes.finishedAt}
			`);
	const reportMetrics = params.includeReportMetrics
		? {
				personWaitSamples: sql<number>`sum((${personRequests(sql`count(*)`)}))`
					.mapWith(Number)
					.as("g_report_person_samples"),
				personWaitSeconds:
					sql<number>`coalesce(sum((${personRequests(sql`sum(${waitSeconds})`)})), 0)`
						.mapWith(Number)
						.as("g_report_person_seconds"),
			}
		: undefined;
	const attemptSummary = db
		.select({
			workKind: outcomes.workKind,
			tool: outcomes.tool,
			model: outcomes.model,
			effort: outcomes.effort,
			attempts: sql<number>`count(*)`.mapWith(Number).as("g_attempts"),
			succeeded:
				sql<number>`sum(case when ${outcomes.outcome}='succeeded' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_succeeded"),
			landedUnverified:
				sql<number>`sum(case when ${outcomes.outcome}='landed_unverified' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_landed_unverified"),
			waitingOnUser:
				sql<number>`sum(case when ${outcomes.outcome}='waiting_on_user' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_waiting_on_user"),
			failed:
				sql<number>`sum(case when ${outcomes.outcome}='failed' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_failed"),
			rejected:
				sql<number>`sum(case when ${outcomes.outcome}='rejected' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_rejected"),
			cancelled:
				sql<number>`sum(case when ${outcomes.outcome}='cancelled' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_cancelled"),
			expired:
				sql<number>`sum(case when ${outcomes.outcome}='expired' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_expired"),
			reworked:
				sql<number>`sum(case when ${outcomes.reworkedAt} is not null then 1 else 0 end)`
					.mapWith(Number)
					.as("g_reworked"),
			decidedByClef:
				sql<number>`sum(case when ${outcomes.decider}='clef' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_decider_clef"),
			decidedByRules:
				sql<number>`sum(case when ${outcomes.decider}='rules' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_decider_rules"),
			decidedByExplore:
				sql<number>`sum(case when ${outcomes.decider}='explore' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_decider_explore"),
			tokensIn: sql<number>`coalesce(sum(${outcomes.tokensIn}),0)`
				.mapWith(Number)
				.as("g_tokens_in"),
			tokensOut: sql<number>`coalesce(sum(${outcomes.tokensOut}),0)`
				.mapWith(Number)
				.as("g_tokens_out"),
			costMicros: sql<number>`coalesce(sum(${reportedCostMicros}),0)`
				.mapWith(Number)
				.as("g_cost_micros"),
			successCostMicros:
				sql<number>`sum(case when ${outcomes.outcome}='succeeded' then ${reportedCostMicros} end)`.as(
					"g_success_cost_micros",
				),
			pricedSuccesses:
				sql<number>`count(case when ${outcomes.outcome}='succeeded' then ${reportedCostMicros} end)`
					.mapWith(Number)
					.as("g_priced_successes"),
			successWallTimeMs:
				sql<number>`coalesce(sum(case when ${outcomes.outcome}='succeeded' then ${outcomes.wallTimeMs} else 0 end),0)`
					.mapWith(Number)
					.as("g_success_wall_ms"),
			verified: sql<number>`sum(case when ${verified} then 1 else 0 end)`
				.mapWith(Number)
				.as("g_verified"),
			weightedAttempts: sql<number>`coalesce(sum(${weight}),0)`
				.mapWith(Number)
				.as("g_weighted_attempts"),
			weightedVerified:
				sql<number>`coalesce(sum(case when ${verified} then ${weight} else 0 end),0)`
					.mapWith(Number)
					.as("g_weighted_verified"),
			pricedAttempts: sql<number>`count(${reportedCostMicros})`
				.mapWith(Number)
				.as("g_priced_attempts"),
			successRounds:
				sql<number>`coalesce(sum(case when ${outcomes.outcome}='succeeded' then ${outcomes.attemptNumber} else 0 end),0)`
					.mapWith(Number)
					.as("g_success_rounds"),
			personAskAttempts:
				sql<number>`sum(case when ${outcomes.outcome}='waiting_on_user' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_person_ask_attempts"),
			personAskItems:
				sql<number>`count(distinct case when ${outcomes.outcome}='waiting_on_user' then ${outcomes.workItemId} end)`
					.mapWith(Number)
					.as("g_person_ask_items"),
			distinctItems: sql<number>`count(distinct ${outcomes.workItemId})`
				.mapWith(Number)
				.as("g_distinct_items"),
			...reportMetrics,
		})
		.from(outcomes)
		.where(
			and(
				eq(outcomes.orgId, params.orgId),
				params.excludeInfrastructure
					? and(
							ne(outcomes.outcome, "expired"),
							or(
								eq(outcomes.outcome, "succeeded"),
								notExists(infrastructureFailure),
							),
						)
					: undefined,
				params.projectId ? eq(outcomes.projectId, params.projectId) : undefined,
				params.workKind ? eq(outcomes.workKind, params.workKind) : undefined,
				params.riskLevel ? eq(outcomes.riskLevel, params.riskLevel) : undefined,
				params.size ? eq(outcomes.size, params.size) : undefined,
				params.tools?.length
					? sql`${outcomes.tool} IN (${sql.join(
							params.tools.map((tool) => sql`${tool}`),
							sql`, `,
						)})`
					: undefined,
				params.viewerUserId
					? // A subquery renders in its own parentheses.
						sql`EXISTS ${db
							.select({ id: items.id })
							.from(items)
							.where(
								and(
									eq(items.orgId, outcomes.orgId),
									eq(items.id, outcomes.workItemId),
									personalWorkFeedPredicate(db, params.viewerUserId),
								),
							)}`
					: undefined,
				params.startedSince
					? gte(outcomes.startedAt, params.startedSince)
					: undefined,
				params.policyRevision !== undefined
					? eq(
							jsonRead(
								db,
								outcomes.metadata,
								["routing", "policyRevision"],
								"number",
							),
							params.policyRevision,
						)
					: undefined,
				params.headroomAbove !== undefined
					? sql`${headroom} > ${params.headroomAbove}`
					: undefined,
				params.headroomAtMost !== undefined
					? lte(headroom, params.headroomAtMost)
					: undefined,
				params.since ? gte(outcomes.finishedAt, params.since) : undefined,
				params.until ? lte(outcomes.finishedAt, params.until) : undefined,
			),
		)
		.groupBy(outcomes.workKind, outcomes.tool, outcomes.model, outcomes.effort)
		.orderBy(
			desc(sql`count(*)`),
			outcomes.workKind,
			outcomes.tool,
			outcomes.model,
			outcomes.effort,
		)
		.limit(limit);
	const projectCosts =
		params.includeProjectCosts && params.since && params.until
			? db
					.select({
						projectId: items.projectId,
						costPerCompletedItemUsd: sql<number | null>`
							CASE WHEN COUNT(${reportedCostMicros}) = COUNT(*)
							THEN SUM(${reportedCostMicros}) / 1000000.0 / COUNT(DISTINCT ${items.id})
							END`
							.mapWith(Number)
							.as("project_cost_per_completed_item_usd"),
					})
					.from(items)
					// Keep SQLite from walking all of the organization's Attempt history first.
					.crossJoin(outcomes)
					.where(
						and(
							eq(items.orgId, params.orgId),
							eq(items.disposition, "completed"),
							gte(items.completedAt, params.since),
							lte(items.completedAt, params.until),
							eq(outcomes.orgId, items.orgId),
							eq(outcomes.workItemId, items.id),
						),
					)
					.groupBy(items.projectId)
			: undefined;
	const [rows, completedProjectCosts] = await Promise.all([
		attemptSummary,
		projectCosts,
	]);
	return {
		observedAt: new Date().toISOString(),
		...(completedProjectCosts && { projectCosts: completedProjectCosts }),
		rows: rows.map(
			({
				successCostMicros,
				pricedSuccesses,
				successWallTimeMs,
				successRounds,
				personAskItems,
				distinctItems,
				personWaitSeconds,
				...row
			}) => ({
				...row,
				roundsPerSuccess: row.succeeded ? successRounds / row.succeeded : null,
				personAsks: distinctItems ? personAskItems / distinctItems : 0,
				personWaitSamples: row.personWaitSamples ?? 0,
				averagePersonWaitSeconds: row.personWaitSamples
					? (personWaitSeconds ?? 0) / row.personWaitSamples
					: null,
				successRate: row.succeeded / row.attempts,
				landedRate: (row.succeeded + row.landedUnverified) / row.attempts,
				reworkRate: row.reworked / row.attempts,
				costPerSuccessMicros:
					row.succeeded && pricedSuccesses === row.succeeded
						? Number(successCostMicros) / row.succeeded
						: null,
				timePerSuccessMs: row.succeeded
					? successWallTimeMs / row.succeeded
					: null,
			}),
		),
	};
}

export interface RoutingWindowOutcomeRow {
	/** Harness actually run; the executor type when none was recorded. */
	tool: string;
	model: string | null;
	days7: RoutingWindowCounts;
	days30: RoutingWindowCounts;
}

export interface RoutingWindowCounts {
	attempts: number;
	succeeded: number;
	/** Work Items with a succeeded or landed-unverified Attempt. */
	landedItems: number;
	/** Reported spend over every Attempt; null unless all were priced. */
	costMicros: number | null;
}

/**
 * Settled Attempts per tool and model over the last 30 and 7 days, aggregated
 * in the database from the outcome records.
 */
export async function summarizeRoutingWindowOutcomes(
	db: DbQueryClient,
	params: { orgId: string; viewerUserId?: string; now: number },
): Promise<RoutingWindowOutcomeRow[]> {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const items = coreTable(db, d1WorkItems);
	const day = 86_400_000;
	const since30 = new Date(params.now - 30 * day).toISOString();
	const since7 = new Date(params.now - 7 * day).toISOString();
	const until = new Date(params.now).toISOString();
	const cost = sql`COALESCE(${outcomes.costMicros}, ${outcomes.estimatedCostUsd} * 1000000)`;
	const tool = sql<string>`coalesce(${outcomes.tool}, ${outcomes.executorType})`;
	const landed = sql`${outcomes.outcome} in ('succeeded', 'landed_unverified')`;
	const inLast7 = sql`${outcomes.finishedAt} >= ${since7}`;
	const sum = (alias: string, expression: SQL) =>
		sql<number>`coalesce(sum(case when ${expression} then 1 else 0 end), 0)`
			.mapWith(Number)
			.as(alias);
	const count = (alias: string, expression: SQL) =>
		sql<number>`count(distinct case when ${expression} then ${outcomes.workItemId} end)`
			.mapWith(Number)
			.as(alias);
	const spend = (alias: string, expression: SQL) =>
		sql<number>`coalesce(sum(case when ${expression} then ${cost} else 0 end), 0)`
			.mapWith(Number)
			.as(alias);
	const priced = (alias: string, expression: SQL) =>
		sql<number>`coalesce(sum(case when ${expression} and ${cost} is not null then 1 else 0 end), 0)`
			.mapWith(Number)
			.as(alias);
	const rows = await db
		.select({
			tool: tool.as("w_tool"),
			model: outcomes.model,
			attempts30: sum("w_attempts_30", sql`1=1`),
			attempts7: sum("w_attempts_7", inLast7),
			succeeded30: sum("w_succeeded_30", sql`${outcomes.outcome}='succeeded'`),
			succeeded7: sum(
				"w_succeeded_7",
				sql`${outcomes.outcome}='succeeded' and ${inLast7}`,
			),
			landed30: count("w_landed_30", landed),
			landed7: count("w_landed_7", sql`${landed} and ${inLast7}`),
			spend30: spend("w_spend_30", sql`1=1`),
			spend7: spend("w_spend_7", inLast7),
			priced30: priced("w_priced_30", sql`1=1`),
			priced7: priced("w_priced_7", inLast7),
		})
		.from(outcomes)
		.where(
			and(
				eq(outcomes.orgId, params.orgId),
				gte(outcomes.finishedAt, since30),
				lte(outcomes.finishedAt, until),
				params.viewerUserId
					? sql`EXISTS ${db
							.select({ id: items.id })
							.from(items)
							.where(
								and(
									eq(items.orgId, outcomes.orgId),
									eq(items.id, outcomes.workItemId),
									personalWorkFeedPredicate(db, params.viewerUserId),
								),
							)}`
					: undefined,
			),
		)
		.groupBy(tool, outcomes.model);
	const window = (
		attempts: number,
		succeeded: number,
		landedItems: number,
		spent: number,
		pricedAttempts: number,
	): RoutingWindowCounts => ({
		attempts,
		succeeded,
		landedItems,
		costMicros: attempts > 0 && pricedAttempts === attempts ? spent : null,
	});
	return rows.map((row) => ({
		tool: row.tool,
		model: row.model,
		days7: window(
			row.attempts7,
			row.succeeded7,
			row.landed7,
			row.spend7,
			row.priced7,
		),
		days30: window(
			row.attempts30,
			row.succeeded30,
			row.landed30,
			row.spend30,
			row.priced30,
		),
	}));
}

/**
 * Attempts whose recorded Clef decision read the same task features. A value
 * Clef could not read is no filter at all.
 */
function taskFeatureMatch(
	db: DbQueryClient,
	outcomes: typeof d1WorkAttemptOutcomes,
	features: TaskFeatures,
): SQL | undefined {
	const matches = (["difficulty", "area", "size"] as const).flatMap((key) => {
		const value = features[key];
		return value
			? [
					eq(
						jsonRead(db, outcomes.metadata, [
							"routing",
							"clef",
							"features",
							key,
						]),
						value,
					),
				]
			: [];
	});
	return matches.length ? and(...matches) : undefined;
}

/** Counts and usage for routing, excluding failures outside the model's control. */
export async function summarizeRoutingOutcomes(
	db: DbQueryClient,
	params: {
		orgId: string;
		viewerUserId?: string;
		workKind?: WorkItemKind;
		checks?: "only" | "exclude";
		/** Only Attempts whose Work was routed with these Clef task features. */
		features?: TaskFeatures;
		since: string;
		until: string;
	},
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const items = coreTable(db, d1WorkItems);
	const cost = observedCostMicros(db, outcomes);
	const provider = jsonRead(db, outcomes.metadata, ["routing", "providerKey"]);
	const success = sql`${outcomes.outcome} in ('succeeded', 'landed_unverified') and ${outcomes.reworkedAt} is null`;
	const ageDays =
		coreStore(db) === "postgres"
			? sql`extract(epoch from (${params.until}::timestamptz - ${outcomes.finishedAt}::timestamptz))::double precision / 86400`
			: sql`julianday(${params.until}) - julianday(${outcomes.finishedAt})`;
	const weight = sql`pow(2, -(${ageDays}) / 7.0)`;
	// Failure provenance is on the original Attempt, including for historical rows.
	const attempts = coreTable(db, d1WorkAttempts);
	const infrastructureFailure = db
		.select({ one: sql`1` })
		.from(attempts)
		.where(
			and(
				eq(attempts.id, outcomes.attemptId),
				eq(attempts.orgId, outcomes.orgId),
				eq(attempts.workItemId, outcomes.workItemId),
				or(
					inArray(jsonRead(db, attempts.metadata, ["failureSource"]), [
						"runner",
						"tedix",
					]),
					eq(jsonRead(db, attempts.metadata, ["failureClass"]), "environment"),
					eq(
						jsonRead(
							db,
							attempts.metadata,
							["routing", "capacityRefused"],
							"boolean",
						),
						booleanValue(db, true),
					),
				),
			),
		);
	const group = [
		outcomes.workKind,
		outcomes.tool,
		outcomes.model,
		outcomes.effort,
		provider,
	];
	const { viewerUserId } = params;
	return db
		.select({
			tool: outcomes.tool,
			model: outcomes.model,
			effort: outcomes.effort,
			provider: sql<string | null>`${provider}`.as("g_provider_key"),
			attempts: sql<number>`count(*)`.mapWith(Number).as("g_attempts"),
			successes: sql<number>`sum(case when ${success} then 1 else 0 end)`
				.mapWith(Number)
				.as("g_successes"),
			weightedAttempts: sql<number>`sum(${weight})`
				.mapWith(Number)
				.as("g_weighted_attempts"),
			weightedSuccesses:
				sql<number>`sum(case when ${success} then ${weight} else 0 end)`
					.mapWith(Number)
					.as("g_weighted_successes"),
			costMicros: sql<number>`coalesce(sum(${cost}), 0)`
				.mapWith(Number)
				.as("g_cost_micros"),
			pricedAttempts: sql<number>`count(${cost})`
				.mapWith(Number)
				.as("g_priced_attempts"),
			tokensIn: sql<number>`coalesce(sum(${outcomes.tokensIn}), 0)`
				.mapWith(Number)
				.as("g_tokens_in"),
			tokensOut: sql<number>`coalesce(sum(${outcomes.tokensOut}), 0)`
				.mapWith(Number)
				.as("g_tokens_out"),
		})
		.from(outcomes)
		.where(
			and(
				eq(outcomes.orgId, params.orgId),
				gte(outcomes.finishedAt, params.since),
				lte(outcomes.finishedAt, params.until),
				notInArray(outcomes.outcome, ["cancelled", "expired"]),
				or(
					notInArray(outcomes.outcome, ["failed", "rejected"]),
					notExists(infrastructureFailure),
				),
				params.workKind ? eq(outcomes.workKind, params.workKind) : undefined,
				params.features
					? taskFeatureMatch(db, outcomes, params.features)
					: undefined,
				params.checks
					? (params.checks === "only" ? exists : notExists)(
							db
								.select({ id: items.id })
								.from(items)
								.where(
									and(
										eq(items.orgId, outcomes.orgId),
										eq(items.id, outcomes.workItemId),
										eq(jsonRead(db, items.metadata, ["reviewStep"]), "check"),
									),
								),
						)
					: undefined,
				viewerUserId
					? exists(
							db
								.select({ id: items.id })
								.from(items)
								.where(
									and(
										eq(items.orgId, outcomes.orgId),
										eq(items.id, outcomes.workItemId),
										personalWorkFeedPredicate(db, viewerUserId),
									),
								),
						)
					: undefined,
			),
		)
		.groupBy(...group)
		.orderBy(desc(sql`count(*)`), ...group)
		.limit(200);
}
