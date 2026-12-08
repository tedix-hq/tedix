import type {
	RoutingProfilePatch,
	RoutingProfileScope,
} from "@tedix/api-contract/schemas/routing-profile";
import {
	and,
	desc,
	eq,
	getColumns,
	gt,
	gte,
	lt,
	lte,
	notExists,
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
	routingProfileFeedback,
	routingProfiles,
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
		ownerOverride?: {
			priorMode: Mode;
			projectId: string | null;
			ownerId: string | null;
		};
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
	const settings = coreTable(db, routingModeSettings);
	const write = db
		.insert(settings)
		.values({
			organizationId: params.organizationId,
			scope: params.scope,
			scopeId: params.scopeId,
			...values,
		})
		.onConflictDoUpdate({
			target: [settings.organizationId, settings.scope, settings.scopeId],
			set: values,
		});
	const override = params.ownerOverride;
	if (
		params.scope !== "work_item" ||
		!override ||
		override.priorMode === params.mode
	) {
		await write;
		return;
	}
	const feedback = coreTable(db, routingProfileFeedback);
	const { scope, scopeId } = routingProfileScopes(
		params.organizationId,
		override.projectId,
		override.ownerId,
	).at(-1)!;
	await db.batch([
		db.insert(feedback).select(sql`
			SELECT ${crypto.randomUUID()}, ${params.organizationId}, ${scope}, ${scopeId},
				${params.scopeId}, ${`Owner changed the Work routing mode from ${override.priorMode} to ${params.mode}`},
				1, 5, ${params.now}
			WHERE ${notExists(
				db
					.select({ scopeId: settings.scopeId })
					.from(settings)
					.where(
						and(
							eq(settings.organizationId, params.organizationId),
							eq(settings.scope, params.scope),
							eq(settings.scopeId, params.scopeId),
							eq(settings.mode, params.mode),
						),
					),
			)}
		`),
		write,
	]);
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
					anyIds(db, decisions.workItemId, [
						...new Set(grouped.map((row) => row.workItemId!)),
					]),
					anyIds(
						db,
						decisions.fingerprint,
						grouped.map((row) => row.fingerprint!),
					),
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

type ProfileScope = { scope: RoutingProfileScope; scopeId: string };

export function routingProfileScopes(
	organizationId: string,
	projectId?: string | null,
	ownerId?: string | null,
): ProfileScope[] {
	return [
		{ scope: "organization", scopeId: organizationId },
		...(projectId ? [{ scope: "project" as const, scopeId: projectId }] : []),
		...(ownerId ? [{ scope: "owner" as const, scopeId: ownerId }] : []),
	];
}

export async function readRoutingProfileLayers(
	db: DbQueryClient,
	organizationId: string,
	scopes: ProfileScope[],
) {
	const settings = coreTable(db, routingProfiles);
	const feedback = coreTable(db, routingProfileFeedback);
	return Promise.all(
		scopes.map(async (scope) => {
			const [setting] = await db
				.select({
					patch: settings.patch,
					updatedAt: settings.updatedAt,
				})
				.from(settings)
				.where(
					and(
						eq(settings.organizationId, organizationId),
						eq(settings.scope, scope.scope),
						eq(settings.scopeId, scope.scopeId),
					),
				);
			const changes = await db
				.select({
					barPoints: feedback.barPoints,
					successValuePercent: feedback.successValuePercent,
				})
				.from(feedback)
				.where(
					and(
						eq(feedback.organizationId, organizationId),
						eq(feedback.scope, scope.scope),
						eq(feedback.scopeId, scope.scopeId),
						setting ? gt(feedback.createdAt, setting.updatedAt) : undefined,
					),
				)
				.orderBy(desc(feedback.createdAt), desc(feedback.id))
				.limit(10);
			return {
				patch: setting?.patch ?? null,
				barPoints: changes.reduce((sum, row) => sum + row.barPoints, 0),
				successValuePercent: changes.reduce(
					(sum, row) => sum + row.successValuePercent,
					0,
				),
			};
		}),
	);
}

export async function listRoutingProfileFeedback(
	db: DbQueryClient,
	organizationId: string,
	scope: ProfileScope,
) {
	const feedback = coreTable(db, routingProfileFeedback);
	return db
		.select()
		.from(feedback)
		.where(
			and(
				eq(feedback.organizationId, organizationId),
				eq(feedback.scope, scope.scope),
				eq(feedback.scopeId, scope.scopeId),
			),
		)
		.orderBy(desc(feedback.createdAt), desc(feedback.id))
		.limit(20);
}

export async function saveRoutingProfile(
	db: DbQueryClient,
	organizationId: string,
	scope: ProfileScope,
	patch: RoutingProfilePatch | null,
	updatedAt: string,
) {
	const settings = coreTable(db, routingProfiles);
	await db
		.insert(settings)
		.values({ organizationId, ...scope, patch, updatedAt })
		.onConflictDoUpdate({
			target: [settings.organizationId, settings.scope, settings.scopeId],
			set: { patch, updatedAt },
			setWhere: lte(settings.updatedAt, updatedAt),
		});
}
