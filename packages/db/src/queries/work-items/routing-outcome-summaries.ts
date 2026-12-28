import {
	workAttemptOutcomes,
	workAttemptRoutingFacts,
} from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import type { TaskFeatures } from "@tedix/api-contract/schemas/task-features";
import {
	and,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lte,
	ne,
	or,
	sql,
} from "drizzle-orm";
import { withinStatementBudget } from "../../core-store/statement-budget";
import type { DbQueryClient } from "../../query-client";
import type { WorkItemKind } from "../../schema/work-item-enums";
import type { RoutingOutcomeSummary } from "../../schema/routing-mode";
import type { AttemptFailureAttribution } from "./attempt-failure-attribution";
import {
	compareNullable,
	summarizeRoutingWindowOutcomes as summarizeWindows,
} from "./routing-outcome-windows";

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

/** Settled Attempts per tool and model over the last 30 and 7 days. */
export function summarizeRoutingWindowOutcomes(
	db: DbQueryClient,
	params: { orgId: string; viewerUserId?: string; now: number },
): Promise<RoutingWindowOutcomeRow[]> {
	return summarizeWindows(db, params);
}

/**
 * Success credit of a landing nobody has confirmed yet. A Check, review or
 * approval that completes its Work raises it to a full success; a send-back,
 * failed Check or rework drops it to none.
 */
const SELF_REPORTED_WEIGHT = 0.5;

type RoutingEvidence = "verified" | "self_reported" | "failed";

const SUCCESS_CREDIT: Record<RoutingEvidence, number> = {
	verified: 1,
	self_reported: SELF_REPORTED_WEIGHT,
	failed: 0,
};

interface RoutingOutcomeParams {
	orgId: string;
	viewerUserId?: string;
	workKind?: WorkItemKind;
	checks?: "only" | "exclude";
	/** Only settled Attempts with these observed task features. */
	features?: TaskFeatures;
	since: string;
	until: string;
}

/** Counts and usage for routing, excluding failures outside the model's control. */
export async function summarizeRoutingOutcomes(
	db: DbQueryClient,
	params: RoutingOutcomeParams & {
		/** Postgres cancels the read at this budget instead of leaving it running. */
		budgetMs?: number;
	},
): Promise<RoutingOutcomeSummary[]> {
	return summarizeRoutingRows(
		await withinStatementBudget(
			db,
			buildRoutingOutcomesQuery(db, params),
			params.budgetMs,
		),
	);
}

/** Settled Attempts per route and result, from their stored facts alone. */
export function buildRoutingOutcomesQuery(
	db: DbQueryClient,
	params: RoutingOutcomeParams,
) {
	const facts = workAttemptRoutingFacts;
	// A landing is refuted when a person sent it back, a Check failed it or a
	// later Attempt reworked it, and confirmed when its Work completed through
	// a Check, review or approval. Until then it is only self-reported.
	const evidence = sql<RoutingEvidence>`(case
		when ${facts.reworkedAt} is not null then 'failed'
		when ${facts.outcome} = 'succeeded' then 'verified'
		when ${facts.outcome} <> 'landed_unverified' then 'failed'
		when ${facts.refutedAt} <= ${params.until} then 'failed'
		when ${facts.confirmedAt} <= ${params.until} then 'verified'
		else 'self_reported' end)`;
	const ageDays = sql`extract(epoch from (${params.until}::timestamptz - ${facts.finishedAt}::timestamptz))::double precision / 86400`;
	const weight = sql`pow(2, -(${ageDays}) / 7.0)`;
	const { viewerUserId, checks, features } = params;
	const requests = workInteractions;
	return db
		.select({
			workKind: facts.workKind,
			tool: facts.tool,
			model: facts.model,
			effort: facts.effort,
			provider: sql<string | null>`${facts.providerKey}`.as("g_provider_key"),
			evidence: evidence.as("g_evidence"),
			// Failures outside the model's control are counted beside the route's
			// results, never in them.
			attribution:
				sql<AttemptFailureAttribution | null>`${facts.failureAttribution}`.as(
					"g_failure_attribution",
				),
			attempts: sql<number>`count(*)`.mapWith(Number).as("g_attempts"),
			weightedAttempts: sql<number>`sum(${weight})`
				.mapWith(Number)
				.as("g_weighted_attempts"),
			costMicros: sql<number>`coalesce(sum(${facts.observedCostMicros}), 0)`
				.mapWith(Number)
				.as("g_cost_micros"),
			pricedAttempts: sql<number>`count(${facts.observedCostMicros})`
				.mapWith(Number)
				.as("g_priced_attempts"),
			tokensIn: sql<number>`coalesce(sum(${facts.tokensIn}), 0)`
				.mapWith(Number)
				.as("g_tokens_in"),
			tokensOut: sql<number>`coalesce(sum(${facts.tokensOut}), 0)`
				.mapWith(Number)
				.as("g_tokens_out"),
			wallTimeMs: sql<number>`coalesce(sum(${facts.wallTimeMs}), 0)`
				.mapWith(Number)
				.as("g_wall_time_ms"),
			timedAttempts: sql<number>`count(${facts.wallTimeMs})`
				.mapWith(Number)
				.as("g_timed_attempts"),
		})
		.from(facts)
		.where(
			and(
				eq(facts.orgId, params.orgId),
				gte(facts.finishedAt, params.since),
				lte(facts.finishedAt, params.until),
				ne(facts.outcome, "cancelled"),
				params.workKind ? eq(facts.workKind, params.workKind) : undefined,
				features?.difficulty
					? eq(facts.difficulty, features.difficulty)
					: undefined,
				features?.area ? eq(facts.area, features.area) : undefined,
				features?.size ? eq(facts.size, features.size) : undefined,
				checks ? eq(facts.isCheck, checks === "only") : undefined,
				// The rule of personalWorkFeedPredicate, on the owner kept here: no
				// lookup of each Work Item.
				viewerUserId
					? or(
							isNull(facts.ownerUserId),
							eq(facts.ownerUserId, viewerUserId),
							// bound-params: a subquery, not a list
							inArray(
								facts.workItemId,
								db
									.select({ id: requests.workItemId })
									.from(requests)
									.where(
										and(
											eq(requests.orgId, params.orgId),
											eq(requests.targetType, "user"),
											eq(requests.targetId, viewerUserId),
											isNotNull(requests.workItemId),
										),
									),
							),
						)
					: undefined,
			),
		)
		.groupBy(
			facts.workKind,
			facts.tool,
			facts.model,
			facts.effort,
			facts.providerKey,
			// The output name: a repeated expression gets new bound parameters,
			// and Postgres would not match it to the selected one.
			sql`${sql.identifier("g_evidence")}`,
			facts.failureAttribution,
		);
}

function summarizeRoutingRows(
	rows: Awaited<ReturnType<typeof buildRoutingOutcomesQuery>>,
): RoutingOutcomeSummary[] {
	const routes = new Map<
		string,
		{
			workKind: string;
			tool: string | null;
			model: string | null;
			effort: string | null;
			provider: string | null;
			attempts: number;
			verifiedSuccesses: number;
			selfReportedSuccesses: number;
			weightedAttempts: number;
			weightedSuccesses: number;
			costMicros: number;
			pricedAttempts: number;
			tokensIn: number;
			tokensOut: number;
			wallTimeMs: number;
			timedAttempts: number;
			/** Failures kept out of the route's results, by who they belong to. */
			excludedFailures: Record<
				Exclude<AttemptFailureAttribution, "model">,
				number
			>;
		}
	>();
	for (const row of rows) {
		const key = JSON.stringify([
			row.workKind,
			row.tool,
			row.model,
			row.effort,
			row.provider,
		]);
		const route = routes.get(key) ?? {
			workKind: row.workKind,
			tool: row.tool,
			model: row.model,
			effort: row.effort,
			provider: row.provider,
			attempts: 0,
			verifiedSuccesses: 0,
			selfReportedSuccesses: 0,
			weightedAttempts: 0,
			weightedSuccesses: 0,
			costMicros: 0,
			pricedAttempts: 0,
			tokensIn: 0,
			tokensOut: 0,
			wallTimeMs: 0,
			timedAttempts: 0,
			excludedFailures: { dispatch: 0, infrastructure: 0, unknown: 0 },
		};
		routes.set(key, route);
		// Even a lost lease can incur a bill. Keep spend separate from the
		// evidence used to judge the model's answer.
		route.costMicros += row.costMicros;
		route.pricedAttempts += row.pricedAttempts;
		if (row.attribution && row.attribution !== "model") {
			route.excludedFailures[row.attribution] += row.attempts;
			continue;
		}
		route.attempts += row.attempts;
		if (row.evidence === "verified") route.verifiedSuccesses += row.attempts;
		if (row.evidence === "self_reported")
			route.selfReportedSuccesses += row.attempts;
		route.weightedAttempts += row.weightedAttempts;
		route.weightedSuccesses +=
			(SUCCESS_CREDIT[row.evidence] ?? 0) * row.weightedAttempts;
		route.tokensIn += row.tokensIn;
		route.tokensOut += row.tokensOut;
		route.wallTimeMs += row.wallTimeMs;
		route.timedAttempts += row.timedAttempts;
	}
	return [...routes.values()]
		.sort(
			(a, b) =>
				b.attempts - a.attempts ||
				compareNullable(a.workKind, b.workKind) ||
				compareNullable(a.tool, b.tool) ||
				compareNullable(a.model, b.model) ||
				compareNullable(a.effort, b.effort) ||
				compareNullable(a.provider, b.provider),
		)
		.slice(0, 200)
		.map(({ workKind: _workKind, ...route }) => ({
			...route,
			successes: route.verifiedSuccesses + route.selfReportedSuccesses,
			/** Every settled result, including the excluded failures. */
			rawAttempts:
				route.attempts +
				route.excludedFailures.dispatch +
				route.excludedFailures.infrastructure +
				route.excludedFailures.unknown,
		}));
}

/** Recorded metered spend after a provider balance observation. The cost of
 * an attempt that crosses the observation is conservatively counted in full. */
export async function sumRoutingSpendSince(
	db: DbQueryClient,
	params: RoutingSpendParams & { budgetMs?: number },
) {
	return withinStatementBudget(
		db,
		buildRoutingSpendQuery(db, params),
		params.budgetMs,
	);
}

interface RoutingSpendParams {
	orgId: string;
	since: string;
	until: string;
	windowStart: string;
}

export function buildRoutingSpendQuery(
	db: DbQueryClient,
	params: RoutingSpendParams,
) {
	const outcomes = workAttemptOutcomes;
	const cost = outcomes.observedCostMicros;
	return db
		.select({
			tool: outcomes.tool,
			model: outcomes.model,
			provider: sql<string | null>`${outcomes.providerKey}`.as(
				"credit_provider",
			),
			costUsd: sql<number>`coalesce(sum(${cost}), 0) / 1000000.0`
				.mapWith(Number)
				.as("credit_cost"),
			windowUsd:
				sql<number>`coalesce(sum(case when ${outcomes.finishedAt} >= ${params.windowStart} then ${cost} else 0 end), 0) / 1000000.0`
					.mapWith(Number)
					.as("credit_window_cost"),
		})
		.from(outcomes)
		.where(
			and(
				eq(outcomes.orgId, params.orgId),
				gt(outcomes.finishedAt, params.since),
				lte(outcomes.finishedAt, params.until),
				eq(outcomes.costBasis, "metered_rate"),
			),
		)
		.groupBy(
			outcomes.tool,
			outcomes.model,
			sql`${sql.identifier("credit_provider")}`,
		);
}
