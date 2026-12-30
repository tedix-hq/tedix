import { anyIds } from "../../core-store/pg-sql";
import type { SelectResultFields } from "drizzle-orm/query-builders/select.types";
import {
	workApprovalDecisions,
	workApprovalProposals,
	workAttempts,
	workBudgetEnvelopes,
	workCaseItems,
	workItemRelations,
	workItems,
	workResourceRequirements,
} from "../../schema-pg/tables/work";
import {
	and,
	desc,
	eq,
	inArray,
	isNull,
	lt,
	ne,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { CREDIT_BUDGET_CURRENCY } from "../../schema/work-budget";
import type { WorkItemKind } from "../../schema/work-item-enums";
import { workItemStoredColumns } from "../../schema/work-items";
import type { ListWorkItemsPageOptions } from "./work-item-list-filters";
import { buildWorkListPageIds } from "./work-item-lists";
import { chunkForBoundParams } from "../../utils/batch";
import {
	buildOrganizationApprovalPolicyRows,
	decodeOrganizationApprovalPolicy,
} from "../os-approval-rules";
import { WORK_ADMISSION_APPROVAL_ACTION } from "./admission-approval-policy";
import { checkExceedsLaneAncestryDepth } from "./admission-statements";
import { workRunnerOwnerIdsByExecutor } from "./runner-owners";
import {
	laneDispatchHasNoSettledResult,
	laneLatestTaskFailure,
	laneRetryGrants,
	laneRetryBackoff,
	workAttemptLimitAvailable,
} from "./attempt-limit";
import { unstartedOverdueCheckAttempt } from "./attempt-expiry-statements";
import { findSpentCreditBudget } from "./budgets";
import {
	buildWorkDeferralHistoryStatement,
	evaluateWorkDeferralWait,
	workDeferralChangedAt,
} from "./deferral";
import {
	dependencyBlocks,
	heldLandingAttemptId,
	workWaitsForChildren,
} from "./dependency-readiness";
import { hasDelegatedWork } from "./child-delegation-tree";
import {
	ACTIVE_ATTEMPT_STATES,
	selectedStoredColumns,
	WorkFactoryError,
} from "./factory-state";
import { workHasUnresolvedHumanInteraction } from "./human-wait";
import { normalizeWorkItemRow } from "./normalization";
import {
	matchesWorkApprovalVersion,
	ownerWorkApprovalIsCurrent,
	ownerWorkDelegation,
} from "./planning-approval";
import type {
	WorkItemReadinessProjectionCursor,
	WorkItemReadinessProjectionRow,
	WorkItemReadinessResult,
} from "./readiness";
import type { ReadinessCapacity } from "./readiness-capacities";
import { deriveReadinessFromCapacity } from "./readiness-derive";
import { evaluateWorkItemReadiness } from "./readiness-evaluate";
import {
	awaitedReviewSteps,
	currentReviewExecutors,
	readinessInheritedAuthority,
} from "./readiness-review";
import { reassignmentWait } from "./reassignment-wait";
import { readinessSharedRunLimit } from "./shared-run-limit";
import { checkRequestTarget, workRunBlockWait } from "./run-block-waits";
import { taskContractRefusal } from "./task-contract";

const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 } as const;
// Leave a slot in the three-connection Pg pool to race a slow connect.
const PG_READINESS_CONCURRENCY = 2;

export async function deriveReadiness(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		availableCapabilities?: string[];
		budgetAdmissible?: boolean;
		resourcesAvailable?: boolean;
		derivedAt?: string;
	},
	capacity?: ReadinessCapacity,
): Promise<WorkItemReadinessResult> {
	const derivedAt = params.derivedAt ?? new Date().toISOString();
	if (!capacity)
		throw new WorkFactoryError(
			"NOT_FOUND",
			`Work Item ${params.workItemId} was not found`,
		);
	return deriveReadinessFromCapacity(db, params, capacity, derivedAt);
}

export async function listWorkItemReadinessProjection(
	db: DbQueryClient,
	params: {
		orgId: string;
		projectId?: string;
		excludeProjectId?: string;
		workKind?: WorkItemKind;
		cursor?: WorkItemReadinessProjectionCursor;
		limit?: number;
		observedAt?: string;
		chronological?: boolean;
		/** Read exactly these accepted Work Items; the cursor and limit are ignored. */
		workItemIds?: readonly string[];
	},
): Promise<{
	data: WorkItemReadinessProjectionRow[];
	nextCursor: WorkItemReadinessProjectionCursor | null;
	hasMore: boolean;
	observedAt: string;
}> {
	const observedAt = params.observedAt ?? new Date().toISOString();
	// Named items are one result, read in one statement.
	const limit = params.workItemIds
		? params.workItemIds.length
		: Math.min(Math.max(1, Math.trunc(params.limit ?? 25)), 50);
	const priorityRank = (priority: SQL) =>
		sql`CASE ${priority} WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`;
	const cursor = params.workItemIds ? undefined : params.cursor;
	const timelineAfter = cursor
		? or(
				lt(workItems.createdAt, cursor.createdAt),
				and(
					eq(workItems.createdAt, cursor.createdAt),
					lt(workItems.id, cursor.id),
				),
			)
		: undefined;
	// The cursor must continue the same key the rows are ordered by. A cursor
	// without a priority (issued before it carried one) reads it from its row.
	const cursorRank = cursor?.priority
		? sql`${PRIORITY_RANK[cursor.priority]}`
		: cursor
			? sql`(SELECT ${priorityRank(sql`cursor_item.priority_level`)} FROM ${workItems} cursor_item WHERE cursor_item.org_id=${params.orgId} AND cursor_item.id=${cursor.id})`
			: undefined;
	const after =
		cursor && !params.chronological
			? or(
					sql`${priorityRank(sql`${workItems.priority}`)}>${cursorRank}`,
					and(
						sql`${priorityRank(sql`${workItems.priority}`)}=${cursorRank}`,
						timelineAfter,
					),
				)
			: timelineAfter;
	const ids = params.workItemIds && [...new Set(params.workItemIds)];
	const rows = await db
		.select(readinessColumns(db, observedAt))
		.from(workItems)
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
				ids ? anyIds(workItems.id, ids) : undefined,
				after,
			),
		)
		.orderBy(
			...(params.chronological
				? []
				: [priorityRank(sql`${workItems.priority}`)]),
			desc(workItems.createdAt),
			desc(workItems.id),
		)
		.limit(ids ? ids.length : limit + 1);
	const hasMore = rows.length > limit;
	const data = await evaluateRows(db, params, rows.slice(0, limit), observedAt);
	const last = data.at(-1)?.workItem;
	return {
		data,
		hasMore,
		nextCursor:
			hasMore && last
				? {
						createdAt: last.createdAt,
						id: last.id,
						...(params.chronological ? {} : { priority: last.priority }),
					}
				: null,
		observedAt,
	};
}

async function readTogether<const T extends readonly PromiseLike<unknown>[]>(
	reads: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
	const concurrency = PG_READINESS_CONCURRENCY;
	const results: unknown[] = [];
	for (let offset = 0; offset < reads.length; offset += concurrency) {
		const group = reads
			.slice(offset, offset + concurrency)
			.map((read) => Promise.resolve(read));
		try {
			results.push(...(await Promise.all(group)));
		} catch (error) {
			// Drain sibling reads before the request closes the pool.
			await Promise.allSettled(group);
			throw error;
		}
	}
	// The groups preserve the order and types of the input queries.
	return results as { -readonly [K in keyof T]: Awaited<T[K]> };
}

function readinessColumns(db: DbQueryClient, observedAt: string) {
	return {
		item: selectedStoredColumns(workItems, workItemStoredColumns),
		checkDepthBlocked: checkExceedsLaneAncestryDepth(workItems).as(
			"check_depth_blocked",
		),
		waitsForChildren: workWaitsForChildren(db, workItems).as(
			"waits_for_children",
		),
		runBlockWait: workRunBlockWait(db, observedAt).as("run_block_wait"),
		checkRequestTarget: checkRequestTarget(observedAt).as(
			"check_request_target",
		),
		reassignmentWait: reassignmentWait(db, observedAt).as("reassignment_wait"),
		laneRetryWait: laneRetryBackoff(db, observedAt).as("lane_retry_wait"),
		latestTaskFailureId: laneLatestTaskFailure(db).as("lane_task_failure"),
		unverifiedLandingAttemptId: heldLandingAttemptId(
			db,
			workItems.orgId,
			workItems.id,
		).as("unverified_landing_attempt_id"),
		settledResultFree: laneDispatchHasNoSettledResult(db).as(
			"settled_result_free",
		),
		humanWait: workHasUnresolvedHumanInteraction(db, observedAt).as(
			"human_wait",
		),
		attemptLimitAvailable: workAttemptLimitAvailable(db).as(
			"attempt_limit_available",
		),
		// Nested SQL preserves outer-column qualification in SELECT projections.
		hasDelegatedWork:
			sql<boolean>`${hasDelegatedWork(workItems.orgId, workItems.id)}`.as(
				"has_delegated_work",
			),
		ownerDelegated: ownerWorkDelegation(db, workItems, observedAt).as(
			"owner_delegated",
		),
	};
}

/** The list and its readiness facts share the same filtered, ordered rows. */
export async function readAcceptedListReadinessPage(
	db: DbQueryClient,
	options: ListWorkItemsPageOptions,
	observedAt: string,
	limit: number,
) {
	const { page, listOrder, defaultLane } = buildWorkListPageIds(
		db,
		{
			...options,
			disposition: "accepted",
			excludeDisposition: undefined,
		},
		limit,
	);
	const rows = await db
		.select({
			...readinessColumns(db, observedAt),
			pageTotal: page.pageTotal,
			...(options.dispatchReadyOnly
				? {
						attemptGrantCount: laneRetryGrants(db)
							.mapWith(Number)
							.as("attempt_grant_count"),
					}
				: {}),
		})
		.from(page)
		.innerJoin(workItems, eq(workItems.id, page.id))
		.orderBy(...listOrder);
	const data = await evaluateRows(db, options, rows, observedAt);
	const items = rows.map(({ item, attemptGrantCount }) => ({
		...normalizeWorkItemRow(item),
		...(defaultLane && !item.executorType && !item.executorId
			? { executorType: "external_agent" as const, executorId: "any-local" }
			: {}),
		...(attemptGrantCount === undefined ? {} : { attemptGrantCount }),
	}));
	return { firstPage: { data: items, total: rows[0]?.pageTotal ?? 0 }, data };
}

async function evaluateRows(
	db: DbQueryClient,
	params: { orgId: string },
	rows: SelectResultFields<ReturnType<typeof readinessColumns>>[],
	observedAt: string,
) {
	const enabledPredicate = sql`envelope.enabled`;
	const items = rows.map(({ item }) => normalizeWorkItemRow(item));
	if (!items.length) return [];
	const itemIds = items.map((item) => item.id);
	const approvalCap = 5000;
	const readApprovals = (ids: string[]) =>
		db
			.select({
				workItemId: workApprovalProposals.workItemId,
				workItemVersion: workItems.version,
				authorityKey: workApprovalProposals.authorityKey,
				action: workApprovalProposals.action,
				deciderType: workApprovalDecisions.deciderType,
				deciderId: workApprovalDecisions.deciderId,
			})
			.from(workApprovalProposals)
			.innerJoin(
				workItems,
				and(
					eq(workItems.orgId, workApprovalProposals.orgId),
					eq(workItems.id, workApprovalProposals.workItemId),
					matchesWorkApprovalVersion(db, workItems),
					ownerWorkApprovalIsCurrent(db, workItems, observedAt),
				),
			)
			.innerJoin(
				workApprovalDecisions,
				and(
					eq(workApprovalDecisions.proposalId, workApprovalProposals.id),
					eq(workApprovalDecisions.decision, "approved"),
					eq(
						workApprovalDecisions.resolvedProposalVersion,
						workApprovalProposals.version,
					),
				),
			)
			.where(
				and(
					eq(workApprovalProposals.orgId, params.orgId),
					anyIds(workApprovalProposals.workItemId, ids),
					eq(workApprovalProposals.action, WORK_ADMISSION_APPROVAL_ACTION),
					eq(workApprovalProposals.status, "approved"),
					sql`${workApprovalProposals.expiresAt}>${observedAt}`,
				),
			)
			.limit(approvalCap + 1);
	// Explicit run blocks and lane retry waits take precedence over history.
	const historyIds = items.flatMap((item, index) =>
		(rows[index]?.runBlockWait ?? rows[index]?.laneRetryWait) == null
			? [item.id]
			: [],
	);
	// The policy belongs to the same read snapshot; don't open a second
	// database connection alongside the batch just to read it.
	const [
		attempts,
		dependencies,
		resources,
		envelopes,
		approvals,
		history,
		spentCreditEnvelope,
		policyRows,
	] = await db.batch([
		db
			.select({
				workItemId: workAttempts.workItemId,
				id: workAttempts.id,
			})
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.orgId, params.orgId),
					anyIds(workAttempts.workItemId, itemIds),
					inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
					sql`${workAttempts.expiresAt}>${observedAt}`,
					sql`NOT ${unstartedOverdueCheckAttempt(db, { orgId: workAttempts.orgId, workItemId: workAttempts.workItemId, runtimeState: workAttempts.runtimeState }, observedAt)}`,
				),
			),
		db
			.select({
				workItemId: workItemRelations.toWorkItemId,
				blockingDependencyId: workItems.id,
			})
			.from(workItemRelations)
			.innerJoin(
				workItems,
				and(
					eq(workItems.orgId, workItemRelations.orgId),
					eq(workItems.id, workItemRelations.fromWorkItemId),
				),
			)
			.where(
				and(
					eq(workItemRelations.orgId, params.orgId),
					anyIds(workItemRelations.toWorkItemId, itemIds),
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
							disposition: workItems.disposition,
							handedInAt: workItems.handedInAt,
							reviewPolicy: workItems.reviewPolicy,
						},
					),
				),
			),
		db
			.select({ workItemId: workResourceRequirements.workItemId })
			.from(workResourceRequirements)
			.where(
				and(
					eq(workResourceRequirements.orgId, params.orgId),
					anyIds(workResourceRequirements.workItemId, itemIds),
				),
			),
		db
			.select({ workItemId: workItems.id })
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, params.orgId),
					anyIds(workItems.id, itemIds),
					sql`EXISTS (
							SELECT 1 FROM ${workBudgetEnvelopes} envelope
							WHERE envelope.org_id=${params.orgId}
								AND ${enabledPredicate}
								AND envelope.mode='stop'
								AND envelope.currency<>${CREDIT_BUDGET_CURRENCY}
								AND (
									(envelope.scope_type='organization' AND envelope.scope_id=${params.orgId})
									OR (envelope.scope_type='work_item' AND envelope.scope_id=${workItems.id})
									OR (envelope.scope_type='project' AND envelope.scope_id=${workItems.projectId})
									OR (envelope.scope_type='case' AND EXISTS (
										SELECT 1 FROM ${workCaseItems} case_item
										WHERE case_item.org_id=${params.orgId}
											AND case_item.work_item_id=${workItems.id}
											AND case_item.case_id=envelope.scope_id
									))
								)
						)`,
				),
			),
		readApprovals(itemIds),
		buildWorkDeferralHistoryStatement(db, params.orgId, historyIds),
		db
			.select({ one: sql`1` })
			.from(workBudgetEnvelopes)
			.where(
				and(
					eq(workBudgetEnvelopes.orgId, params.orgId),
					sql`${workBudgetEnvelopes.enabled}`,
					eq(workBudgetEnvelopes.currency, CREDIT_BUDGET_CURRENCY),
					eq(workBudgetEnvelopes.mode, "stop"),
					sql`${workBudgetEnvelopes.alertedPercent}>=100`,
				),
			)
			.limit(1),
		buildOrganizationApprovalPolicyRows(db, params.orgId),
	]);
	const approvalPolicy = decodeOrganizationApprovalPolicy(
		params.orgId,
		policyRows,
	);
	const historyByItem = new Map<string, (typeof history)[number][]>();
	for (const attempt of history) {
		const itemHistory = historyByItem.get(attempt.workItemId);
		if (itemHistory) itemHistory.push(attempt);
		else historyByItem.set(attempt.workItemId, [attempt]);
	}
	const activeAttempts = new Map(attempts.map((row) => [row.workItemId, row]));
	const blockers = new Map(
		dependencies.map((row) => [row.workItemId, row.blockingDependencyId]),
	);
	const requirements = new Set(resources.map((row) => row.workItemId));
	const budgets = new Set(envelopes.map((row) => row.workItemId));
	// On overflow, preserve the original cap independently for each item page.
	const approvalPages =
		approvals.length > approvalCap && items.length > 50
			? await readTogether(
					chunkForBoundParams(itemIds, 50).map((ids) => readApprovals(ids)),
				)
			: [approvals];
	const approvalsByItem = new Map<string, typeof approvals>();
	for (const page of approvalPages) {
		if (page.length > approvalCap) continue;
		for (const approval of page) {
			const receipts = approvalsByItem.get(approval.workItemId);
			if (receipts) receipts.push(approval);
			else approvalsByItem.set(approval.workItemId, [approval]);
		}
	}
	// Only a deferred latest run asks what changed since it.
	const deferredIds = items.flatMap((item) => {
		const latest = historyByItem.get(item.id)?.[0];
		return latest?.outcome === "cancelled" &&
			latest.metadata.laneResult &&
			typeof latest.metadata.laneResult === "object" &&
			!Array.isArray(latest.metadata.laneResult) &&
			latest.metadata.laneResult.outcome === "deferred"
			? [item.id]
			: [];
	});
	const runnerExecutorId = (item: (typeof items)[number]) =>
		item.executorType === "external_agent" &&
		approvalsByItem.get(item.id)?.some((row) => row.deciderType === "user")
			? item.executorId
			: null;
	const executorIds = [
		...new Set(items.flatMap((item) => runnerExecutorId(item) ?? [])),
	];
	const [changes, reviewExecutors, reviewSteps] = await readTogether([
		deferredIds.length
			? db
					.select({
						workItemId: workItems.id,
						at: workDeferralChangedAt(db, workItems).as("deferral_change_at"),
					})
					.from(workItems)
					.where(
						and(
							eq(workItems.orgId, params.orgId),
							anyIds(workItems.id, deferredIds),
						),
					)
			: Promise.resolve([]),
		currentReviewExecutors(db, params.orgId, items, observedAt),
		awaitedReviewSteps(db, params.orgId, items, observedAt),
	]);
	const changedAt = new Map(changes.map((row) => [row.workItemId, row.at]));
	const runnerOwners = await workRunnerOwnerIdsByExecutor(
		db,
		params.orgId,
		executorIds,
		observedAt,
	);
	const projectItem = async (
		item: (typeof items)[number],
		index: number,
	): Promise<WorkItemReadinessProjectionRow> => ({
		workItem: {
			id: item.id,
			title: item.title,
			disposition: item.disposition,
			workKind: item.workKind,
			riskLevel: item.riskLevel,
			priority: item.priority,
			projectId: item.projectId,
			accountableOwnerType: item.accountableOwnerType,
			accountableOwnerId: item.accountableOwnerId,
			createdAt: item.createdAt,
			updatedAt: item.updatedAt,
			version: item.version,
		},
		hasLiveAttempt: activeAttempts.has(item.id),
		readiness: evaluateWorkItemReadiness({
			approvalPolicy,
			humanWait: Boolean(rows[index]?.humanWait),
			runBlockWait: rows[index]?.runBlockWait,
			checkRequestTarget: rows[index]?.checkRequestTarget,
			reassignmentWait: rows[index]?.reassignmentWait,
			deferralWait:
				rows[index]?.runBlockWait ??
				rows[index]?.laneRetryWait ??
				(await evaluateWorkDeferralWait(
					item,
					observedAt,
					historyByItem.get(item.id) ?? [],
					async () => changedAt.get(item.id) ?? "",
				)),
			item,
			checkDepthBlocked: rows[index]?.checkDepthBlocked,
			ownerDelegated: Boolean(rows[index]?.ownerDelegated),
			attemptLimitAvailable: Boolean(rows[index]?.attemptLimitAvailable),
			runLimit: await readinessSharedRunLimit(
				db,
				item,
				Boolean(rows[index]?.hasDelegatedWork),
				observedAt,
			),
			latestTaskFailureId: rows[index]?.latestTaskFailureId,
			unverifiedLandingAttemptId: rows[index]?.unverifiedLandingAttemptId,
			settledResult: rows[index] ? !rows[index].settledResultFree : false,
			inheritedAuthority: await readinessInheritedAuthority(
				db,
				item,
				observedAt,
			),
			contractRefusal: await taskContractRefusal(db, item, observedAt),
			derivedAt: observedAt,
			activeAttemptId: activeAttempts.get(item.id)?.id,
			reviewExecutorId: reviewExecutors.get(item.id),
			reviewStep: reviewSteps.get(item.id),
			blockingDependencyId: blockers.get(item.id),
			waitsForChildren: Boolean(rows[index]?.waitsForChildren),
			hasResourceRequirement: requirements.has(item.id),
			hasBudgetEnvelope: budgets.has(item.id),
			approvalReceipts: approvalsByItem.get(item.id) ?? [],
			// The same used-up credit budget check readiness makes for one item.
			spentCreditBudget: spentCreditEnvelope.length
				? await findSpentCreditBudget(db, {
						orgId: params.orgId,
						workItemId: item.id,
					})
				: null,
			runnerOwnerIds: runnerOwners.get(runnerExecutorId(item) ?? "") ?? [],
		}),
	});
	const data: WorkItemReadinessProjectionRow[] = [];
	const rowConcurrency = PG_READINESS_CONCURRENCY;
	for (const group of chunkForBoundParams(items, rowConcurrency)) {
		const offset = data.length;
		data.push(
			...(await readTogether(
				group.map((item, index) => projectItem(item, offset + index)),
			)),
		);
	}
	return data;
}
