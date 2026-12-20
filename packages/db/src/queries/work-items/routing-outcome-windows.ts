import type { TaskFeatures } from "@tedix/api-contract/schemas/task-features";
import { and, eq, gte, lte, sql, type SQL } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { workAttemptOutcomes as d1WorkAttemptOutcomes } from "../../schema/work-attempts";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { personalWorkFeedPredicate } from "./personal-feed";
import { historicalTaskFeatures } from "./realized-task-features";
import type {
	RoutingWindowCounts,
	RoutingWindowOutcomeRow,
} from "./routing-outcome-summaries";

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
export function taskFeatureMatch(db: DbQueryClient, features: TaskFeatures) {
	const realized = historicalTaskFeatures(db);
	return and(
		...(["difficulty", "area", "size"] as const).map((key) => {
			const value = features[key];
			return value ? eq(realized(key), value) : undefined;
		}),
	);
}

export function compareNullable(a: string | null, b: string | null) {
	if (a === b) return 0;
	if (a === null) return 1;
	if (b === null) return -1;
	return a < b ? -1 : 1;
}
