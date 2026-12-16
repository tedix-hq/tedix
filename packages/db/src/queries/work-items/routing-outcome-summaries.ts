import type { TaskFeatures } from "@tedix/api-contract/schemas/task-features";
import {
	and,
	desc,
	eq,
	exists,
	gte,
	inArray,
	lte,
	notExists,
	notInArray,
	or,
	sql,
	type SQL,
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { booleanValue, coreStore, jsonRead } from "../../core-store/dialect";
import { withinStatementBudget } from "../../core-store/statement-budget";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkItemKind,
	workAttempts as d1WorkAttempts,
	workAttemptOutcomes as d1WorkAttemptOutcomes,
	workEvents as d1WorkEvents,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { personalWorkFeedPredicate } from "./personal-feed";
import { observedCostMicros } from "./work-cost-queries";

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

/**
 * Success credit of a landing nobody has confirmed yet. A Check, review or
 * approval that completes its Work raises it to a full success; a send-back,
 * failed Check or rework drops it to none.
 */
const SELF_REPORTED_WEIGHT = 0.5;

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
		/** Postgres cancels the read at this budget instead of leaving it running. */
		budgetMs?: number;
	},
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const items = coreTable(db, d1WorkItems);
	const cost = observedCostMicros(db, outcomes);
	const provider = jsonRead(db, outcomes.metadata, ["routing", "providerKey"]);
	const events = coreTable(db, d1WorkEvents);
	// `|| ''` keeps the planner on the per-item event index instead
	// of walking the organization's events of that type or time range.
	const laterEvent = (type: string, extra?: SQL) =>
		sql`exists (select 1 from ${events} later_event
			where later_event.org_id = ${outcomes.orgId}
				and later_event.work_item_id = ${outcomes.workItemId}
				and later_event.event_type || '' = ${type}
				and later_event.occurred_at || '' >= ${outcomes.finishedAt}
				and later_event.occurred_at || '' <= ${params.until}
				${extra ? sql`and ${extra}` : sql``})`;
	// A landing is refuted when a person sent it back, a Check failed it or a
	// later Attempt reworked it, and confirmed when its Work completed through
	// a Check, review or approval. Until then it is only self-reported.
	const evidence = sql`(case
		when ${outcomes.reworkedAt} is not null then 'failed'
		when ${outcomes.outcome} = 'succeeded' then 'verified'
		when ${outcomes.outcome} <> 'landed_unverified' then 'failed'
		when exists (select 1 from ${events} sent_back
			where sent_back.attempt_id = ${outcomes.attemptId}
				and sent_back.event_type = 'work.hand_in_sent_back'
				and sent_back.occurred_at <= ${params.until}) then 'failed'
		when ${laterEvent("work.review_failed")} then 'failed'
		when ${laterEvent(
			"work.completed",
			sql`${jsonRead(db, sql`later_event.payload`, ["verification", "method"])} in ('check', 'review', 'approval')`,
		)} then 'verified'
		else 'self_reported' end)`;
	const successCredit = sql`(case ${evidence} when 'verified' then 1.0 when 'self_reported' then ${sql.raw(String(SELF_REPORTED_WEIGHT))} else 0 end)`;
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
	const query = db
		.select({
			tool: outcomes.tool,
			model: outcomes.model,
			effort: outcomes.effort,
			provider: sql<string | null>`${provider}`.as("g_provider_key"),
			attempts: sql<number>`count(*)`.mapWith(Number).as("g_attempts"),
			verifiedSuccesses:
				sql<number>`sum(case when ${evidence} = 'verified' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_verified_successes"),
			selfReportedSuccesses:
				sql<number>`sum(case when ${evidence} = 'self_reported' then 1 else 0 end)`
					.mapWith(Number)
					.as("g_self_reported_successes"),
			weightedAttempts: sql<number>`sum(${weight})`
				.mapWith(Number)
				.as("g_weighted_attempts"),
			weightedSuccesses: sql<number>`sum(${successCredit} * ${weight})`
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
	const rows = await withinStatementBudget(db, query, params.budgetMs);
	return rows.map((row) => ({
		...row,
		successes: row.verifiedSuccesses + row.selfReportedSuccesses,
	}));
}
