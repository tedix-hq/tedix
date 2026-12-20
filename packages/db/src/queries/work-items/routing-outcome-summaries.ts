import type { TaskFeatures } from "@tedix/api-contract/schemas/task-features";
import {
	and,
	eq,
	getTableName,
	gt,
	gte,
	lte,
	ne,
	sql,
	type SQL,
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead } from "../../core-store/dialect";
import { withinStatementBudget } from "../../core-store/statement-budget";
import type { DbQueryClient } from "../../query-client";
import { workAttemptOutcomes as d1WorkAttemptOutcomes } from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import type { WorkItemKind } from "../../schema/work-item-enums";
import { workItems as d1WorkItems } from "../../schema/work-items";
import type { RoutingOutcomeSummary } from "../../schema/routing-mode";
import { historicalTaskFeatures } from "./realized-task-features";
import {
	type AttemptFailureAttribution,
	outcomeFailureAttribution,
} from "./attempt-failure-attribution";
import { personalWorkFeedPredicate } from "./personal-feed";
import { observedCostMicros } from "./observed-cost";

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

/** Match current predictions against observed historical labels. */
function taskFeatureMatch(db: DbQueryClient, features: TaskFeatures) {
	const realized = historicalTaskFeatures(db);
	return and(
		...(["difficulty", "area", "size"] as const).map((key) => {
			const value = features[key];
			return value ? eq(realized(key), value) : undefined;
		}),
	);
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

/** Counts and usage for routing, excluding failures outside the model's control. */
export async function summarizeRoutingOutcomes(
	db: DbQueryClient,
	params: {
		orgId: string;
		viewerUserId?: string;
		workKind?: WorkItemKind;
		checks?: "only" | "exclude";
		/** Only settled Attempts with these observed task features. */
		features?: TaskFeatures;
		since: string;
		until: string;
		/** Postgres cancels the read at this budget instead of leaving it running. */
		budgetMs?: number;
	},
): Promise<RoutingOutcomeSummary[]> {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const items = coreTable(db, d1WorkItems);
	const cost = observedCostMicros(db, outcomes);
	const provider = jsonRead(db, outcomes.metadata, ["routing", "providerKey"]);
	const events = coreTable(db, d1WorkEvents);
	const postgres = coreStore(db) === "postgres";
	// Correlated references name their table: without a join, Drizzle may
	// render a bare "attempt_id", which inside the subquery means its own column.
	const outer = (column: { name: string }) =>
		sql`${sql.identifier(getTableName(outcomes))}.${sql.identifier(column.name)}`;
	// D1 needs the per-item index. Postgres can seek by item, type and time;
	// keep the probe correlated so it cannot pre-scan all events of that type.
	const eventField = (name: "event_type" | "occurred_at") =>
		sql`later_event.${sql.identifier(name)}${postgres ? sql`` : sql` || ''`}`;
	const laterEvent = (type: string, extra?: SQL) =>
		sql`exists (select 1 from ${events} later_event
			where later_event.org_id = ${outer(outcomes.orgId)}
				and later_event.work_item_id = ${outer(outcomes.workItemId)}
				and ${eventField("event_type")} = ${type}
				and ${eventField("occurred_at")} >= ${outer(outcomes.finishedAt)}
				and ${eventField("occurred_at")} <= ${params.until}
				${extra ? sql`and ${extra}` : sql``}
				${postgres ? sql`offset 0` : sql``})`;
	// A landing is refuted when a person sent it back, a Check failed it or a
	// later Attempt reworked it, and confirmed when its Work completed through
	// a Check, review or approval. Until then it is only self-reported.
	// It is a grouping key so each row's event lookups run once; inside several
	// aggregates Postgres ran them once per aggregate.
	const evidence = sql<RoutingEvidence>`(case
		when ${outcomes.reworkedAt} is not null then 'failed'
		when ${outcomes.outcome} = 'succeeded' then 'verified'
		when ${outcomes.outcome} <> 'landed_unverified' then 'failed'
		when exists (select 1 from ${events} sent_back
			where sent_back.attempt_id = ${outer(outcomes.attemptId)}
				and sent_back.event_type = 'work.hand_in_sent_back'
				and sent_back.occurred_at <= ${params.until}
				${postgres ? sql`offset 0` : sql``}) then 'failed'
		when ${laterEvent("work.review_failed")} then 'failed'
		when ${laterEvent(
			"work.completed",
			sql`${jsonRead(db, sql`later_event.payload`, ["verification", "method"])} in ('check', 'review', 'approval')`,
		)} then 'verified'
		else 'self_reported' end)`;
	const ageDays = postgres
		? sql`extract(epoch from (${params.until}::timestamptz - ${outcomes.finishedAt}::timestamptz))::double precision / 86400`
		: sql`julianday(${params.until}) - julianday(${outcomes.finishedAt})`;
	const weight = sql`pow(2, -(${ageDays}) / 7.0)`;
	// Failures outside the model's control are counted beside the route's
	// results, never in them. Grouped like the evidence, so it is read once.
	const attribution = sql<AttemptFailureAttribution | null>`case
		when ${outcomes.outcome} = 'expired' then 'infrastructure'
		else ${outcomeFailureAttribution(db, outcomes)} end`;
	const { viewerUserId, checks } = params;
	// The Work row is read by key as a scalar subquery. As an EXISTS or a join,
	// Postgres took the feature filter for about one row and scanned every Work
	// Item once per outcome (24 s for 13k outcomes); it never turns a scalar
	// subquery into a join, so each row is one unique-index lookup.
	const itemKey = and(
		eq(items.orgId, outcomes.orgId),
		eq(items.id, outcomes.workItemId),
	);
	const isCheck = sql`coalesce(${jsonRead(db, items.metadata, ["reviewStep"])}, '') = 'check'`;
	const matchingItem = db
		.select({ one: sql`1`.as("matching_item") })
		.from(items)
		.where(
			and(
				itemKey,
				viewerUserId ? personalWorkFeedPredicate(db, viewerUserId) : undefined,
				checks === "only" ? isCheck : undefined,
				checks === "exclude" && viewerUserId
					? sql`not (${isCheck})`
					: undefined,
				checks === "exclude" && !viewerUserId ? isCheck : undefined,
			),
		);
	const where = and(
		eq(outcomes.orgId, params.orgId),
		gte(outcomes.finishedAt, params.since),
		lte(outcomes.finishedAt, params.until),
		ne(outcomes.outcome, "cancelled"),
		params.workKind ? eq(outcomes.workKind, params.workKind) : undefined,
		params.features ? taskFeatureMatch(db, params.features) : undefined,
		viewerUserId || checks === "only"
			? sql`${matchingItem} is not null`
			: checks === "exclude"
				? sql`${matchingItem} is null`
				: undefined,
	);
	const query = db
		.select({
			workKind: outcomes.workKind,
			tool: outcomes.tool,
			model: outcomes.model,
			effort: outcomes.effort,
			provider: sql<string | null>`${provider}`.as("g_provider_key"),
			evidence: evidence.as("g_evidence"),
			attribution: attribution.as("g_failure_attribution"),
			attempts: sql<number>`count(*)`.mapWith(Number).as("g_attempts"),
			weightedAttempts: sql<number>`sum(${weight})`
				.mapWith(Number)
				.as("g_weighted_attempts"),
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
			wallTimeMs: sql<number>`coalesce(sum(${outcomes.wallTimeMs}), 0)`
				.mapWith(Number)
				.as("g_wall_time_ms"),
			timedAttempts: sql<number>`count(${outcomes.wallTimeMs})`
				.mapWith(Number)
				.as("g_timed_attempts"),
		})
		.from(outcomes)
		.where(where)
		.groupBy(
			outcomes.workKind,
			outcomes.tool,
			outcomes.model,
			outcomes.effort,
			provider,
			// The output name: a repeated expression gets new bound parameters,
			// and Postgres would not match it to the selected one.
			sql`${sql.identifier("g_evidence")}`,
			sql`${sql.identifier("g_failure_attribution")}`,
		);
	const rows = await withinStatementBudget(db, query, params.budgetMs);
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

function compareNullable(a: string | null, b: string | null) {
	if (a === b) return 0;
	if (a === null) return 1;
	if (b === null) return -1;
	return a < b ? -1 : 1;
}

/** Recorded metered spend after a provider balance observation. The cost of
 * an attempt that crosses the observation is conservatively counted in full. */
export async function sumRoutingSpendSince(
	db: DbQueryClient,
	params: {
		orgId: string;
		since: string;
		until: string;
		windowStart: string;
		budgetMs?: number;
	},
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const provider = jsonRead(db, outcomes.metadata, ["routing", "providerKey"]);
	const cost = observedCostMicros(db, outcomes);
	const query = db
		.select({
			tool: outcomes.tool,
			model: outcomes.model,
			provider: sql<string | null>`${provider}`.as("credit_provider"),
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
				sql`${jsonRead(db, outcomes.metadata, ["costBasis"])} = 'metered_rate'`,
			),
		)
		.groupBy(
			outcomes.tool,
			outcomes.model,
			sql`${sql.identifier("credit_provider")}`,
		);
	return withinStatementBudget(db, query, params.budgetMs);
}
