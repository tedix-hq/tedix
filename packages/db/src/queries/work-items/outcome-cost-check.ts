import { and, eq, gte, lte, sql } from "drizzle-orm";
import { withinStatementBudget } from "../../core-store/statement-budget";
import type { DbQueryClient } from "../../query-client";
import { workAttemptOutcomes as outcomes } from "../../schema-pg/core";
import { summarizeWorkAttemptOutcomes } from "./attempt-outcomes";
import {
	calculatedOutcomeCosts,
	type OutcomeCosts,
	savedOutcomeCosts,
} from "./observed-cost";
import { buildRoutingSpendQuery } from "./routing-outcome-summaries";
import { listWorkOverEstimate } from "./work-cost-variance";

/**
 * Compares the costs saved on outcome rows with the ones the Usage page still
 * works out from metadata. Returns counts, timings and equal or different,
 * never a cost. Goes away with the calculated costs (Work 8435eabf).
 */
export async function compareOutcomeCosts(
	db: DbQueryClient,
	input: { orgId: string; from: string; to: string },
): Promise<string[]> {
	const { orgId, from, to } = input;
	const calculated = calculatedOutcomeCosts();
	const reads: Record<string, (costs: OutcomeCosts) => PromiseLike<unknown>> = {
		outcomes: async (costs) => {
			const { rows, projectCosts } = await summarizeWorkAttemptOutcomes(
				db,
				{
					orgId,
					since: from,
					until: to,
					limit: 1000,
					includeProjectCosts: true,
				},
				costs,
			);
			return { rows, projectCosts: sorted(projectCosts ?? []) };
		},
		over_estimate: (costs) =>
			listWorkOverEstimate(db, { orgId, from, to }, costs),
		provider_spend: async (costs) =>
			sorted(
				await buildRoutingSpendQuery(
					db,
					{ orgId, since: from, until: to, windowStart: from },
					costs,
				),
			),
	};
	const lines: string[] = [];
	for (const [name, read] of Object.entries(reads)) {
		const startedAt = Date.now();
		const saved = await read(savedOutcomeCosts);
		const savedMs = Date.now() - startedAt;
		const before = await read(calculated);
		const calculatedMs = Date.now() - startedAt - savedMs;
		const equal = JSON.stringify(saved) === JSON.stringify(before);
		lines.push(
			`${name}: ${equal ? "equal" : "DIFFERENT"}; saved ${savedMs} ms, calculated ${calculatedMs} ms`,
		);
	}
	const differs = (key: keyof OutcomeCosts) =>
		sql<number>`count(*) filter (where ${savedOutcomeCosts[key]} is distinct from ${calculated[key]})`
			.mapWith(Number)
			.as(`differs_${key}`);
	const month = new Date(Date.parse(to) - 30 * 86_400_000).toISOString();
	const [row] = await withinStatementBudget(
		db,
		db
			.select({
				runs: sql<number>`count(*)`.mapWith(Number).as("compared_runs"),
				reportedMicros: differs("reportedMicros"),
				observedMicros: differs("observedMicros"),
				expectedUsd: differs("expectedUsd"),
				basis: differs("basis"),
				providerKey: differs("providerKey"),
			})
			.from(outcomes)
			.where(
				and(
					eq(outcomes.orgId, orgId),
					gte(outcomes.finishedAt, month),
					lte(outcomes.finishedAt, to),
				),
			),
		10_000,
	);
	lines.push(`runs of 30 days that differ: ${JSON.stringify(row)}`);
	return lines;
}

const sorted = (rows: unknown[]) =>
	rows.map((row) => JSON.stringify(row)).sort();
