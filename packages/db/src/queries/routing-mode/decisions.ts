import {
	and,
	desc,
	eq,
	getColumns,
	gte,
	isNotNull,
	isNull,
	lt,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { withinStatementBudget } from "../../core-store/statement-budget";
import type { DbQueryClient } from "../../query-client";
import { routingDecisions as decisions } from "../../schema-pg/tables/routing";
import { workAttempts as attempts } from "../../schema-pg/tables/work";

type RoutingDecisionRow = typeof decisions.$inferSelect;

export async function insertRoutingDecision(
	db: DbQueryClient,
	row: typeof decisions.$inferInsert,
): Promise<void> {
	await db.insert(decisions).values(row);
}

export async function listRecentRoutingDecisions(
	db: DbQueryClient,
	params: {
		organizationId: string;
		limit: number;
		workItemsOnly?: boolean;
		since?: string;
	},
): Promise<RoutingDecisionRow[]> {
	return db
		.select()
		.from(decisions)
		.where(
			and(
				eq(decisions.organizationId, params.organizationId),
				params.workItemsOnly ? isNotNull(decisions.workItemId) : undefined,
				params.since ? gte(decisions.createdAt, params.since) : undefined,
			),
		)
		.orderBy(desc(decisions.createdAt))
		.limit(Math.min(Math.max(params.limit, 1), 100));
}

/** Clef's picks since a time, newest first, with the decision detail that lists the menu. */
export async function listRoutingPicksSince(
	db: DbQueryClient,
	params: {
		organizationId: string;
		since: string;
		limit: number;
		/** Postgres cancels the read at this budget instead of leaving it running. */
		budgetMs?: number;
	},
) {
	const query = db
		.select({
			id: decisions.id,
			workItemId: decisions.workItemId,
			workVersion: decisions.workVersion,
			detail: decisions.detail,
		})
		.from(decisions)
		.where(
			and(
				eq(decisions.organizationId, params.organizationId),
				eq(decisions.status, "ok"),
				or(isNull(decisions.decider), eq(decisions.decider, "Clef")),
				gte(decisions.createdAt, params.since),
			),
		)
		.orderBy(desc(decisions.createdAt))
		.limit(Math.min(Math.max(params.limit, 1), 5000));
	return withinStatementBudget(db, query, params.budgetMs);
}

/**
 * Clef's picks since a time, counted per chosen executor and model. Reads the
 * counts instead of up to 5,000 decision rows with their full detail. As in
 * `reportRoutePicks`, a Work revision and retry counts once (its newest ask)
 * and a shadow request not at all.
 */
export async function countRoutingPicksByRoute(
	db: DbQueryClient,
	params: {
		organizationId: string;
		since: string;
		/** Postgres cancels the read at this budget instead of leaving it running. */
		budgetMs?: number;
	},
) {
	const pickKey = sql<string>`case when ${decisions.workItemId} is null then ${decisions.id} else ${decisions.workItemId} || ':' || coalesce(${decisions.workVersion}::text, '') || ':' || coalesce(${decisions.detail} ->> 'afterAttemptId', '') end`;
	const latest = db
		.select({
			tool: sql<string | null>`${decisions.executor}`.as("pick_tool"),
			model: sql<string | null>`${decisions.detail} ->> 'selectedModel'`.as(
				"pick_model",
			),
			recency:
				sql<number>`row_number() over (partition by ${pickKey} order by ${decisions.createdAt} desc, ${decisions.id} desc)`.as(
					"pick_recency",
				),
		})
		.from(decisions)
		.where(
			and(
				eq(decisions.organizationId, params.organizationId),
				eq(decisions.status, "ok"),
				or(isNull(decisions.decider), eq(decisions.decider, "Clef")),
				gte(decisions.createdAt, params.since),
				sql`${decisions.detail} ->> 'chosenKey' is not null`,
				sql`${decisions.detail} -> 'shadow' is distinct from 'true'::jsonb`,
			),
		)
		.as("latest_picks");
	const query = db
		.select({
			tool: latest.tool,
			model: latest.model,
			picks: sql<number>`count(*)`.mapWith(Number).as("pick_count"),
		})
		.from(latest)
		.where(eq(latest.recency, 1))
		.groupBy(latest.tool, latest.model);
	return withinStatementBudget(db, query, params.budgetMs);
}

export async function listRoutingHistory(
	db: DbQueryClient,
	input: {
		organizationId: string;
		workItemId?: string;
		decider?: "Clef" | "Jev";
		status?: RoutingDecisionRow["status"];
		since?: string;
		until?: string;
		collapse: boolean;
		cursor?: { at: string; id: string };
		limit: number;
	},
) {
	const decider = sql<"Clef" | "Jev" | null>`coalesce(${decisions.decider}, case
		when ${decisions.model} = 'typesafe/jev' then 'Jev'
		when ${decisions.model} = 'clef' or ${decisions.model} like 'clef/%' then 'Clef'
		end)`;
	const filter = and(
		eq(decisions.organizationId, input.organizationId),
		input.workItemId ? eq(decisions.workItemId, input.workItemId) : undefined,
		input.decider ? eq(decider, input.decider) : undefined,
		input.status ? eq(decisions.status, input.status) : undefined,
		input.since ? gte(decisions.createdAt, input.since) : undefined,
		input.until ? lt(decisions.createdAt, input.until) : undefined,
	);
	const olderThan = (at: SQLWrapper, id: SQLWrapper) =>
		input.cursor
			? sql`(${at}, ${id}) < (${input.cursor.at}, ${input.cursor.id})`
			: undefined;

	const partition = sql`partition by ${decisions.workItemId},
		${decisions.workVersion}, coalesce(${decisions.fingerprint}, ${decisions.id})`;
	const ranked = db
		.select({
			id: decisions.id,
			createdAt: decisions.createdAt,
			repeatCount: sql<number>`count(*) over (${partition})`
				.mapWith(Number)
				.as("repeat_count"),
			rank: sql<number>`row_number() over (${partition}
			order by ${decisions.createdAt} desc, ${decisions.id} desc)`.as(
				"decision_rank",
			),
		})
		.from(decisions)
		.where(filter)
		.as("ranked_decisions");

	const rows = input.collapse
		? await db
				.select({
					...getColumns(decisions),
					decider: decider.as("resolved_decider"),
					repeatCount: ranked.repeatCount,
				})
				.from(ranked)
				.innerJoin(decisions, eq(decisions.id, ranked.id))
				.where(and(eq(ranked.rank, 1), olderThan(ranked.createdAt, ranked.id)))
				.orderBy(desc(ranked.createdAt), desc(ranked.id))
				.limit(input.limit + 1)
		: await db
				.select({
					...getColumns(decisions),
					decider: decider.as("resolved_decider"),
					repeatCount: sql<number>`1`.as("repeat_count"),
				})
				.from(decisions)
				.where(and(filter, olderThan(decisions.createdAt, decisions.id)))
				.orderBy(desc(decisions.createdAt), desc(decisions.id))
				.limit(input.limit + 1);

	const data = rows.slice(0, input.limit);
	const last = rows.length > input.limit ? data.at(-1) : undefined;
	// A collapsed row stands for every decision in its group, so callers
	// need each member's id to find the Attempts linked to older repeats.
	const groupKey = (row: {
		workItemId: string | null;
		workVersion: number | null;
		fingerprint: string | null;
	}) => JSON.stringify([row.workItemId, row.workVersion, row.fingerprint]);
	const grouped = data.filter((row) => row.repeatCount > 1 && row.fingerprint);
	const members = new Map<string, string[]>();
	if (grouped.length > 0) {
		const repeats = await db
			.select({
				id: decisions.id,
				workItemId: decisions.workItemId,
				workVersion: decisions.workVersion,
				fingerprint: decisions.fingerprint,
			})
			.from(decisions)
			.where(
				and(
					filter,
					// Fingerprints exist only on Work Item decisions; matching the
					// items first keeps this on the per-item index.
					sql`${decisions.workItemId} = ANY(${sql.param([...new Set(grouped.map((row) => row.workItemId))])}::text[])`,
					sql`${decisions.fingerprint} = ANY(${sql.param(grouped.map((row) => row.fingerprint))}::text[])`,
				),
			);
		for (const row of repeats) {
			const key = groupKey(row);
			members.set(key, [...(members.get(key) ?? []), row.id]);
		}
	}
	return {
		data: data.map((row) => ({
			...row,
			decisionIds:
				row.repeatCount > 1 && row.fingerprint
					? (members.get(groupKey(row)) ?? [row.id])
					: [row.id],
		})),
		nextCursor: last ? { at: last.createdAt, id: last.id } : null,
	};
}

export async function listRoutingDecisionAttempts(
	db: DbQueryClient,
	organizationId: string,
	decisions: Pick<RoutingDecisionRow, "id" | "workItemId">[],
) {
	if (decisions.length === 0) return [];
	const decisionId = sql<string>`${attempts.metadata} #>> '{routing,decisionId}'`;
	const workItemIds = [
		...new Set(
			decisions.flatMap((row) => (row.workItemId ? [row.workItemId] : [])),
		),
	];
	return db
		.select({
			decisionId: decisionId.as("routing_decision_id"),
			workItemId: attempts.workItemId,
			id: attempts.id,
			attemptNumber: attempts.attemptNumber,
			runtimeState: attempts.runtimeState,
			outcome: attempts.outcome,
		})
		.from(attempts)
		.where(
			and(
				eq(attempts.orgId, organizationId),
				sql`${attempts.workItemId} = ANY(${sql.param(workItemIds)}::text[])`,
				sql`${decisionId} = ANY(${sql.param(decisions.map((row) => row.id))}::text[])`,
			),
		)
		.orderBy(desc(attempts.attemptNumber));
}
