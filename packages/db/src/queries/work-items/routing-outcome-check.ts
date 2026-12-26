import {
	and,
	eq,
	getTableName,
	gte,
	lte,
	ne,
	sql,
	type SQL,
} from "drizzle-orm";
import { withinStatementBudget } from "../../core-store/statement-budget";
import type { DbQueryClient } from "../../query-client";
import {
	workAttemptOutcomes,
	workEvents,
	workItems,
} from "../../schema-pg/core";
import type { RoutingOutcomeSummary } from "../../schema/routing-mode";
import {
	type AttemptFailureAttribution,
	outcomeFailureAttribution,
} from "./attempt-failure-attribution";
import { personalWorkFeedPredicate } from "./personal-feed";
import {
	buildRoutingOutcomesQuery,
	type RoutingEvidence,
	type RoutingOutcomeParams,
	summarizeRoutingRows,
} from "./routing-outcome-summaries";
import { taskFeatureMatch } from "./routing-outcome-windows";

/**
 * Compares the summary read from stored facts with the one worked out from
 * each run's own records, on the same fixed windows. Returns counts, timings
 * and equal or different, never a figure. Goes away, with the query below,
 * once production agrees (Work 11d979f0).
 */
export async function compareRoutingOutcomes(
	db: DbQueryClient,
	input: { orgId: string; windows: { since: string; until: string }[] },
): Promise<string[]> {
	const lines: string[] = [];
	const filters: [string, Partial<RoutingOutcomeParams>][] = [
		["all", {}],
		["checks", { checks: "only" }],
		["coding, no checks", { checks: "exclude", workKind: "coding" }],
		[
			"medium size",
			{ features: { size: "medium", area: null, difficulty: null } },
		],
		[
			"general difficulty",
			{ features: { difficulty: "general", area: null, size: null } },
		],
	];
	for (const window of input.windows)
		for (const [name, filter] of filters) {
			const params = { orgId: input.orgId, ...window, ...filter };
			const started = Date.now();
			const stored = summarizeRoutingRows(
				await withinStatementBudget(
					db,
					buildRoutingOutcomesQuery(db, params),
					10_000,
				),
			);
			const storedMs = Date.now() - started;
			const calculated = await withinStatementBudget(
				db,
				calculatedRoutingOutcomesQuery(db, params),
				10_000,
			).catch(() => null);
			if (!calculated) {
				lines.push(
					`${window.since} to ${window.until}, ${name}: not compared, the calculated read did not finish; stored ${storedMs} ms`,
				);
				continue;
			}
			const worked = summarizeRoutingRows(calculated);
			const calculatedMs = Date.now() - started - storedMs;
			const runs = worked.reduce(
				(sum, route) => sum + (route.rawAttempts ?? 0),
				0,
			);
			lines.push(
				`${window.since} to ${window.until}, ${name}: ${sameRoutingSummary(stored, worked) ? "equal" : "DIFFERENT"}; ${worked.length} routes, ${runs} runs; stored ${storedMs} ms, calculated ${calculatedMs} ms`,
			);
		}
	return lines;
}

/** Equal apart from the last digits of a sum, which depend on the row order. */
export function sameRoutingSummary(
	a: RoutingOutcomeSummary[],
	b: RoutingOutcomeSummary[],
): boolean {
	const sorted = (rows: RoutingOutcomeSummary[]) =>
		rows
			.map((row) => ({
				key: JSON.stringify([
					row.attempts,
					row.tool,
					row.model,
					row.effort,
					row.provider,
					row.rawAttempts,
					row.costMicros,
				]),
				row,
			}))
			.sort((x, y) => (x.key < y.key ? -1 : 1))
			.map(({ row }) => row);
	const same = (x: unknown, y: unknown): boolean => {
		if (typeof x === "number" && typeof y === "number")
			return Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x), Math.abs(y));
		if (x && y && typeof x === "object" && typeof y === "object") {
			const keys = Object.keys(x);
			return (
				keys.length === Object.keys(y).length &&
				keys.every((key) =>
					same(x[key as keyof typeof x], y[key as keyof typeof y]),
				)
			);
		}
		return x === y;
	};
	return same(sorted(a), sorted(b));
}

/** The summary as it was read until 26 Dec 2026: four places per run. */
export function calculatedRoutingOutcomesQuery(
	db: DbQueryClient,
	params: RoutingOutcomeParams,
) {
	const outcomes = workAttemptOutcomes;
	const items = workItems;
	const cost = outcomes.observedCostMicros;
	const provider = sql`${outcomes.metadata} #>> '{routing,providerKey}'`;
	const events = workEvents;
	// Correlated references name their table: without a join, Drizzle may
	// render a bare "attempt_id", which inside the subquery means its own column.
	const outer = (column: { name: string }) =>
		sql`${sql.identifier(getTableName(outcomes))}.${sql.identifier(column.name)}`;
	// Postgres can seek by item, type and time;
	// keep the probe correlated so it cannot pre-scan all events of that type.
	const eventField = (name: "event_type" | "occurred_at") =>
		sql`later_event.${sql.identifier(name)}`;
	const laterEvent = (type: string, extra?: SQL) =>
		sql`exists (select 1 from ${events} later_event
			where later_event.org_id = ${outer(outcomes.orgId)}
				and later_event.work_item_id = ${outer(outcomes.workItemId)}
				and ${eventField("event_type")} = ${type}
				and ${eventField("occurred_at")} >= ${outer(outcomes.finishedAt)}
				and ${eventField("occurred_at")} <= ${params.until}
				${extra ? sql`and ${extra}` : sql``}
				offset 0)`;
	// Seek by Attempt and filter its events. In Postgres, keep type and time
	// out of index selection so each probe cannot walk the org's event history.
	const sendBackEvents = sql`${events} sent_back`;
	const sendBackFilter = sql` || ''`;
	// A landing is refuted when a person sent it back, a Check failed it or a
	// later Attempt reworked it, and confirmed when its Work completed through
	// a Check, review or approval. Until then it is only self-reported.
	// It is a grouping key so each row's event lookups run once; inside several
	// aggregates Postgres ran them once per aggregate.
	const evidence = sql<RoutingEvidence>`(case
		when ${outcomes.reworkedAt} is not null then 'failed'
		when ${outcomes.outcome} = 'succeeded' then 'verified'
		when ${outcomes.outcome} <> 'landed_unverified' then 'failed'
		when exists (select 1 from ${sendBackEvents}
			where sent_back.attempt_id = ${outer(outcomes.attemptId)}
				and sent_back.org_id = ${outer(outcomes.orgId)}
				and sent_back.event_type${sendBackFilter} = 'work.hand_in_sent_back'
				and sent_back.occurred_at${sendBackFilter} <= ${params.until}
				offset 0) then 'failed'
		when ${laterEvent("work.review_failed")} then 'failed'
		when ${laterEvent(
			"work.completed",
			sql`later_event.payload #>> '{verification,method}' in ('check', 'review', 'approval')`,
		)} then 'verified'
		else 'self_reported' end)`;
	const ageDays = sql`extract(epoch from (${params.until}::timestamptz - ${outcomes.finishedAt}::timestamptz))::double precision / 86400`;
	const weight = sql`pow(2, -(${ageDays}) / 7.0)`;
	// Failures outside the model's control are counted beside the route's
	// results, never in them. Grouped like the evidence, so it is read once.
	const attribution = sql<AttemptFailureAttribution | null>`case
		when ${outcomes.outcome} = 'expired' then 'infrastructure'
		else ${outcomeFailureAttribution(db)} end`;
	const { viewerUserId, checks } = params;
	// The Work row is read by key as a scalar subquery. As an EXISTS or a join,
	// Postgres took the feature filter for about one row and scanned every Work
	// Item once per outcome (24 s for 13k outcomes); it never turns a scalar
	// subquery into a join, so each row is one unique-index lookup.
	const itemKey = and(
		eq(items.orgId, outcomes.orgId),
		eq(items.id, outcomes.workItemId),
	);
	const isCheck = sql`coalesce(${items.metadata} #>> '{reviewStep}', '') = 'check'`;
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
	return db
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
}
