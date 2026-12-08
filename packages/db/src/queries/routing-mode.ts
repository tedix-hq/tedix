import {
	and,
	desc,
	eq,
	getColumns,
	gte,
	lt,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds, jsonRead } from "../core-store/dialect";
import { workAttempts as d1WorkAttempts } from "../schema/work-items";
import type { DbQueryClient } from "../query-client";
import {
	routingDecisions as d1RoutingDecisions,
	routingModeSettings,
	type RoutingDecisionRow,
	type RoutingModeSettingRow,
} from "../schema/routing-mode";

type Scope = RoutingModeSettingRow["scope"];
type Mode = RoutingModeSettingRow["mode"];

export async function listRoutingModeSettings(
	db: DbQueryClient,
	organizationId: string,
): Promise<RoutingModeSettingRow[]> {
	return db
		.select()
		.from(routingModeSettings)
		.where(eq(routingModeSettings.organizationId, organizationId))
		.orderBy(desc(routingModeSettings.updatedAt))
		.limit(500);
}

/** The organization row and any pins on the given project and Work Item. */
export async function readRoutingModeScopes(
	db: DbQueryClient,
	params: {
		organizationId: string;
		projectId?: string | null;
		workItemId?: string | null;
	},
): Promise<RoutingModeSettingRow[]> {
	const scopes = [
		and(
			eq(routingModeSettings.scope, "organization"),
			eq(routingModeSettings.scopeId, params.organizationId),
		),
		params.projectId
			? and(
					eq(routingModeSettings.scope, "project"),
					eq(routingModeSettings.scopeId, params.projectId),
				)
			: undefined,
		params.workItemId
			? and(
					eq(routingModeSettings.scope, "work_item"),
					eq(routingModeSettings.scopeId, params.workItemId),
				)
			: undefined,
	].filter(Boolean);
	return db
		.select()
		.from(routingModeSettings)
		.where(
			and(
				eq(routingModeSettings.organizationId, params.organizationId),
				or(...scopes),
			),
		);
}

export async function upsertRoutingModeSetting(
	db: DbQueryClient,
	params: {
		organizationId: string;
		scope: Scope;
		scopeId: string;
		mode: Mode;
		economySuccessFloor?: number | null;
		label?: string | null;
		updatedBy: string | null;
		now: string;
	},
): Promise<void> {
	const values = {
		mode: params.mode,
		label: params.label ?? null,
		updatedBy: params.updatedBy,
		updatedAt: params.now,
		...(params.economySuccessFloor !== undefined
			? { economySuccessFloor: params.economySuccessFloor }
			: {}),
	};
	await db
		.insert(routingModeSettings)
		.values({
			organizationId: params.organizationId,
			scope: params.scope,
			scopeId: params.scopeId,
			...values,
		})
		.onConflictDoUpdate({
			target: [
				routingModeSettings.organizationId,
				routingModeSettings.scope,
				routingModeSettings.scopeId,
			],
			set: values,
		});
}

export async function deleteRoutingModeSetting(
	db: DbQueryClient,
	params: { organizationId: string; scope: Scope; scopeId: string },
): Promise<void> {
	await db
		.delete(routingModeSettings)
		.where(
			and(
				eq(routingModeSettings.organizationId, params.organizationId),
				eq(routingModeSettings.scope, params.scope),
				eq(routingModeSettings.scopeId, params.scopeId),
			),
		);
}

export async function insertRoutingDecision(
	db: DbQueryClient,
	row: typeof d1RoutingDecisions.$inferInsert,
): Promise<void> {
	await db.insert(coreTable(db, d1RoutingDecisions)).values(row);
}

export async function listRecentRoutingDecisions(
	db: DbQueryClient,
	params: { organizationId: string; limit: number },
): Promise<RoutingDecisionRow[]> {
	const routingDecisions = coreTable(db, d1RoutingDecisions);
	return db
		.select()
		.from(routingDecisions)
		.where(eq(routingDecisions.organizationId, params.organizationId))
		.orderBy(desc(routingDecisions.createdAt))
		.limit(Math.min(Math.max(params.limit, 1), 100));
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
	const decisions = coreTable(db, d1RoutingDecisions);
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
	return {
		data,
		nextCursor: last ? { at: last.createdAt, id: last.id } : null,
	};
}

export async function listRoutingDecisionAttempts(
	db: DbQueryClient,
	organizationId: string,
	decisions: Pick<RoutingDecisionRow, "id" | "workItemId">[],
) {
	if (decisions.length === 0) return [];
	const attempts = coreTable(db, d1WorkAttempts);
	const decisionId = sql<string>`${jsonRead(db, attempts.metadata, ["routing", "decisionId"])}`;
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
				anyIds(db, attempts.workItemId, [
					...new Set(
						decisions.flatMap((row) =>
							row.workItemId ? [row.workItemId] : [],
						),
					),
				]),
				anyIds(
					db,
					decisionId,
					decisions.map((row) => row.id),
				),
			),
		)
		.orderBy(desc(attempts.attemptNumber));
}
