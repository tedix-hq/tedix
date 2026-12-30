import { alias } from "drizzle-orm/pg-core";
import {
	workAttempts,
	workItemRelations,
	workItems,
} from "../../schema-pg/tables/work";
import { dependencyBlocks } from "./dependency-readiness";
import {
	canonicalSettlementMetadata,
	createCommitResolver,
	settlementCommitShas,
} from "../git-commit-aliases";
import {
	and,
	desc,
	eq,
	gt,
	inArray,
	isNull,
	lt,
	ne,
	or,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { ACTIVE_ATTEMPT_STATES } from "./factory-state";
import { personalWorkFeedPredicate } from "./personal-feed";
import { prefixedColumns } from "../../utils/select";
import {
	type WorkAttempt,
	type WorkAttemptOutcome,
	type WorkAttemptRuntimeState,
} from "../../schema/work-attempts";
import type {
	WorkItemDisposition,
	WorkItemKind,
	WorkItemPriority,
	WorkItemRiskLevel,
} from "../../schema/work-item-enums";
import {
	beforeCursor,
	dispatchHoldReason,
	itemSummarySelection,
	pageLimit,
	recoveryPredicate,
} from "./projection-helpers";

export interface WorkFactoryProjectionCursor {
	at: string;
	id: string;
}

export interface WorkFactoryItemSummaryRow {
	id: string;
	title: string;
	disposition: WorkItemDisposition;
	workKind: WorkItemKind;
	riskLevel: WorkItemRiskLevel;
	priority: WorkItemPriority;
	projectId: string | null;
	accountableOwnerType: "user" | "tedi" | "team" | "system" | null;
	accountableOwnerId: string | null;
}

export interface WorkAttemptProjectionRow {
	attempt: WorkAttempt;
	workItem: WorkFactoryItemSummaryRow;
}
export type WorkRecoverySignal =
	| "dependencies_blocked"
	| "latest_attempt_failed"
	| "latest_attempt_expired"
	| "attempt_lease_elapsed"
	| "dispatch_held";

export interface WorkRecoveryProjectionRow extends WorkFactoryItemSummaryRow {
	sortAt: string;
	signals: WorkRecoverySignal[];
	dispatchHoldReason?: string;
	blockingDependencyCount: number;
	latestAttemptId: string | null;
	latestAttemptState: WorkAttemptRuntimeState | null;
	latestAttemptOutcome: WorkAttemptOutcome | null;
	latestAttemptFinishedAt: string | null;
	latestAttemptExpiresAt: string | null;
}

interface ProjectionPage<T> {
	data: T[];
	nextCursor: WorkFactoryProjectionCursor | null;
	hasMore: boolean;
}

interface ListOrgWorkAttemptsParams {
	orgId: string;
	viewerUserId?: string;
	projectId?: string;
	excludeProjectId?: string;
	workItemId?: string;
	runtimeStates?: WorkAttemptRuntimeState[];
	outcomes?: WorkAttemptOutcome[];
	executorType?: "human" | "tedi" | "external_agent";
	feedActor?: "tedis";
	/** Only attempts whose lease is live at this time, by isWorkAttemptLive. */
	liveAt?: string;
	cursor?: WorkFactoryProjectionCursor;
	limit?: number;
}

export function buildOrgWorkAttemptsPage(
	db: DbQueryClient,
	params: ListOrgWorkAttemptsParams,
) {
	const states = params.liveAt
		? [...ACTIVE_ATTEMPT_STATES]
		: params.runtimeStates;
	// Bound values cannot match SQLite's partial index for active attempts.
	const allActive =
		states?.length === ACTIVE_ATTEMPT_STATES.length &&
		ACTIVE_ATTEMPT_STATES.every((state) => states.includes(state));
	const stateFilter = allActive
		? sql`${workAttempts.runtimeState} IN ('queued', 'running', 'waiting', 'retrying')`
		: states?.length
			? inArray(workAttempts.runtimeState, states) // bound-params: at most 8 runtime states.
			: undefined;
	return db
		.select({
			attempt: prefixedColumns(workAttempts, "factory_attempt"),
			workItem: itemSummarySelection(db),
		})
		.from(workAttempts)
		.innerJoin(
			workItems,
			and(
				eq(workItems.orgId, workAttempts.orgId),
				eq(workItems.id, workAttempts.workItemId),
			),
		)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				params.viewerUserId
					? personalWorkFeedPredicate(db, params.viewerUserId)
					: undefined,
				params.excludeProjectId
					? or(
							isNull(workItems.projectId),
							ne(workItems.projectId, params.excludeProjectId),
						)
					: undefined,
				params.projectId
					? eq(workItems.projectId, params.projectId)
					: undefined,
				params.workItemId
					? eq(workAttempts.workItemId, params.workItemId)
					: undefined,
				stateFilter,
				params.liveAt
					? and(
							isNull(workAttempts.outcome),
							gt(workAttempts.expiresAt, params.liveAt),
						)
					: undefined,
				params.outcomes?.length
					? // bound-params: API contract limits outcomes to 4 values.
						inArray(workAttempts.outcome, params.outcomes)
					: undefined,
				params.executorType
					? eq(workAttempts.executorType, params.executorType)
					: undefined,
				params.feedActor === "tedis"
					? inArray(workAttempts.executorType, ["tedi", "external_agent"])
					: undefined,
				params.cursor
					? sql`(${workAttempts.startedAt}, ${workAttempts.id}) < (${params.cursor.at}, ${params.cursor.id})`
					: undefined,
			),
		)
		.orderBy(desc(workAttempts.startedAt), desc(workAttempts.id))
		.limit(pageLimit(params.limit) + 1);
}

export async function listOrgWorkAttempts(
	db: DbQueryClient,
	params: ListOrgWorkAttemptsParams,
): Promise<ProjectionPage<WorkAttemptProjectionRow>> {
	const limit = pageLimit(params.limit);
	const rows = await buildOrgWorkAttemptsPage(db, params);
	const resolver = createCommitResolver(db);
	const page = rows.slice(0, limit) as WorkAttemptProjectionRow[];
	await resolver.resolveMany(
		page.flatMap((row) => settlementCommitShas(row.attempt.metadata)),
	);
	const data = await Promise.all(
		page.map(async (row) => ({
			...row,
			attempt: {
				...row.attempt,
				metadata: await canonicalSettlementMetadata(
					resolver,
					row.attempt.metadata,
				),
			},
		})),
	);
	const last = data.at(-1);
	return {
		data,
		hasMore: rows.length > limit,
		nextCursor:
			rows.length > limit && last
				? { at: last.attempt.startedAt, id: last.attempt.id }
				: null,
	};
}

export async function listOrgWorkRecovery(
	db: DbQueryClient,
	params: {
		orgId: string;
		projectId?: string;
		excludeProjectId?: string;
		workKind?: WorkItemKind;
		riskLevel?: WorkItemRiskLevel;
		priority?: WorkItemPriority;
		signal?: WorkRecoverySignal;
		observedAt: string;
		cursor?: WorkFactoryProjectionCursor;
		limit?: number;
	},
): Promise<ProjectionPage<WorkRecoveryProjectionRow>> {
	const limit = pageLimit(params.limit);
	// The latest attempt per item is one seek on uniq_work_attempt_number for
	// each candidate item. Ranking every attempt of the organization with
	// ROW_NUMBER read ~11.9M rows (~1 s) per call on 21 Nov 2026 and drove
	// main D1 into overload.
	const latest = alias(workAttempts, "latest");
	const newest = alias(workAttempts, "newest");
	const latestAttemptId = db
		.select({ id: newest.id })
		.from(newest)
		.where(
			and(
				eq(newest.orgId, workItems.orgId),
				eq(newest.workItemId, workItems.id),
			),
		)
		.orderBy(desc(newest.attemptNumber))
		.limit(1);
	const blocker = alias(workItems, "blocker");
	const blockers = db.$with("blockers").as(
		db
			.select({
				workItemId: sql<string>`${workItemRelations.toWorkItemId}`.as(
					"work_item_id",
				),
				blockingCount: sql<number>`COUNT(*)`.as("blocking_count"),
			})
			.from(workItemRelations)
			.innerJoin(
				blocker,
				and(
					eq(blocker.orgId, workItemRelations.orgId),
					eq(blocker.id, workItemRelations.fromWorkItemId),
				),
			)
			.where(
				and(
					eq(workItemRelations.orgId, params.orgId),
					eq(workItemRelations.relationType, "blocks"),
					dependencyBlocks(
						db,
						{
							orgId: workItemRelations.orgId,
							fromId: workItemRelations.fromWorkItemId,
							toId: workItemRelations.toWorkItemId,
							metadata: workItemRelations.metadata,
						},
						{
							disposition: blocker.disposition,
							handedInAt: blocker.handedInAt,
							reviewPolicy: blocker.reviewPolicy,
						},
					),
				),
			)
			.groupBy(workItemRelations.toWorkItemId),
	);
	const sortAt = sql<string>`COALESCE(${workItems.updatedAt}, ${workItems.createdAt})`;
	const rows = await db
		.with(blockers)
		.select({
			id: workItems.id,
			title: workItems.title,
			disposition: workItems.disposition,
			workKind: workItems.workKind,
			riskLevel: workItems.riskLevel,
			priority: workItems.priority,
			projectId: workItems.projectId,
			accountableOwnerType: workItems.accountableOwnerType,
			accountableOwnerId: workItems.accountableOwnerId,
			sortAt: sortAt.as("sortAt"),
			dispatchHoldReason: dispatchHoldReason(db).as("dispatchHoldReason"),
			blockingDependencyCount:
				sql<unknown>`COALESCE(${blockers.blockingCount}, 0)`.as(
					"blockingDependencyCount",
				),
			latestAttemptId: sql<string | null>`${latest.id}`.as("latestAttemptId"),
			latestAttemptState:
				sql<WorkAttemptRuntimeState | null>`${latest.runtimeState}`.as(
					"latestAttemptState",
				),
			latestAttemptOutcome:
				sql<WorkAttemptOutcome | null>`${latest.outcome}`.as(
					"latestAttemptOutcome",
				),
			latestAttemptFinishedAt: sql<string | null>`${latest.finishedAt}`.as(
				"latestAttemptFinishedAt",
			),
			latestAttemptExpiresAt: sql<string | null>`${latest.expiresAt}`.as(
				"latestAttemptExpiresAt",
			),
		})
		.from(workItems)
		.leftJoin(
			latest,
			and(
				eq(latest.orgId, workItems.orgId),
				eq(latest.id, sql`(${latestAttemptId})`),
			),
		)
		.leftJoin(blockers, eq(blockers.workItemId, workItems.id))
		.where(
			and(
				eq(workItems.orgId, params.orgId),
				eq(workItems.disposition, "accepted"),
				params.excludeProjectId
					? or(
							isNull(workItems.projectId),
							ne(workItems.projectId, params.excludeProjectId),
						)
					: undefined,
				params.projectId
					? eq(workItems.projectId, params.projectId)
					: undefined,
				params.workKind ? eq(workItems.workKind, params.workKind) : undefined,
				params.riskLevel
					? eq(workItems.riskLevel, params.riskLevel)
					: undefined,
				params.priority ? eq(workItems.priority, params.priority) : undefined,
				recoveryPredicate(
					db,
					params.signal,
					params.observedAt,
					latest,
					blockers.blockingCount,
				),
				params.cursor
					? or(
							lt(sortAt, params.cursor.at),
							and(
								eq(sortAt, params.cursor.at),
								lt(workItems.id, params.cursor.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(desc(sortAt), desc(workItems.id))
		.limit(limit + 1);
	const data: WorkRecoveryProjectionRow[] = rows.slice(0, limit).map((row) => {
		const signals: WorkRecoverySignal[] = [];
		if (Number(row.blockingDependencyCount) > 0)
			signals.push("dependencies_blocked");
		if (row.latestAttemptState === "failed")
			signals.push("latest_attempt_failed");
		if (row.latestAttemptState === "expired")
			signals.push("latest_attempt_expired");
		if (
			row.latestAttemptState &&
			["queued", "running", "waiting", "retrying"].includes(
				row.latestAttemptState,
			) &&
			row.latestAttemptExpiresAt !== null &&
			row.latestAttemptExpiresAt <= params.observedAt
		)
			signals.push("attempt_lease_elapsed");
		if (row.dispatchHoldReason) signals.push("dispatch_held");
		return {
			id: row.id,
			title: row.title,
			disposition: row.disposition,
			workKind: row.workKind,
			riskLevel: row.riskLevel,
			priority: row.priority,
			projectId: row.projectId,
			accountableOwnerType: row.accountableOwnerType,
			accountableOwnerId: row.accountableOwnerId,
			sortAt: row.sortAt,
			signals,
			...(row.dispatchHoldReason
				? { dispatchHoldReason: row.dispatchHoldReason }
				: {}),
			blockingDependencyCount: Number(row.blockingDependencyCount),
			latestAttemptId: row.latestAttemptId,
			latestAttemptState: row.latestAttemptState,
			latestAttemptOutcome: row.latestAttemptOutcome,
			latestAttemptFinishedAt: row.latestAttemptFinishedAt,
			latestAttemptExpiresAt: row.latestAttemptExpiresAt,
		};
	});
	const last = data.at(-1);
	return {
		data,
		hasMore: rows.length > limit,
		nextCursor:
			rows.length > limit && last ? { at: last.sortAt, id: last.id } : null,
	};
}
