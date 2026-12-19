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
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	workApprovalDecisions as d1WorkApprovalDecisions,
	workApprovalProposals as d1WorkApprovalProposals,
} from "../../schema/work-approvals";
import {
	workBudgetEnvelopes as d1WorkBudgetEnvelopes,
	workResourceRequirements as d1WorkResourceRequirements,
} from "../../schema/work-factory";
import { workCaseItems as d1WorkCaseItems } from "../../schema/work-cases";
import { CREDIT_BUDGET_CURRENCY } from "../../schema/work-budget";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import type { WorkItemKind } from "../../schema/work-item-enums";
import {
	workItemRelations as d1WorkItemRelations,
	workItems as d1WorkItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import { chunkForBoundParams } from "../../utils/batch";
import { getOrganizationApprovalPolicy } from "../os-approval-rules";
import { WORK_ADMISSION_APPROVAL_ACTION } from "./admission-approval-policy";
import { ensureWorkRiskApproval } from "./risk-approvals";
import { workRunnerOwnerIds } from "./runner-owners";
import {
	laneDispatchHasNoSettledResult,
	laneLatestTaskFailure,
	laneRetryBackoff,
	workAttemptLimitAvailable,
} from "./attempt-limit";
import { unstartedOverdueCheckAttempt } from "./attempt-expiry";
import { findSpentCreditBudget } from "./budgets";
import {
	buildWorkDeferralHistoryStatement,
	evaluateWorkDeferralWait,
	workDeferralChangedAt,
	workDeferralWait,
} from "./deferral";
import {
	dependencyBlocks,
	heldLandingAttemptId,
	workWaitsForChildren,
} from "./dependency-readiness";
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
import { evaluateWorkItemReadiness } from "./readiness-evaluate";
import {
	currentReviewExecutor,
	openWorkCheck,
	readinessInheritedAuthority,
} from "./readiness-review";
import { reassignmentWait } from "./reassignment-wait";
import { workRunBlockWait } from "./run-block-waits";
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
	const item = capacity.item;
	const runnerOwnerIds =
		capacity.approvalReceipts.some((row) => row.deciderType === "user") ||
		capacity.riskApprovals.some(
			(row) => row.approverType === "user" && row.status === "approved",
		)
			? await workRunnerOwnerIds(db, item, derivedAt)
			: [];
	const riskApprovalChanged = await ensureWorkRiskApproval(
		db,
		item,
		derivedAt,
		{
			...capacity,
			runnerOwnerIds,
		},
	);
	const spentCreditBudget = capacity.hasSpentCreditBudget
		? await findSpentCreditBudget(db, {
				orgId: params.orgId,
				workItemId: params.workItemId,
			})
		: null;
	return evaluateWorkItemReadiness({
		approvalPolicy: capacity.approvalPolicy,
		runBlockWait: capacity.runBlockWait,
		reassignmentWait: capacity.reassignmentWait,
		deferralWait:
			capacity.runBlockWait ??
			capacity.laneRetryWait ??
			(await evaluateWorkDeferralWait(
				item,
				derivedAt,
				capacity.history,
				async () => {
					// Risk approval creation can itself wake a deferred run after the batch.
					if (
						riskApprovalChanged &&
						item.disposition === "accepted" &&
						(item.riskLevel === "critical" ||
							(item.riskLevel === "high" && !capacity.ownerDelegated))
					) {
						const [change] = await db
							.select({
								at: workDeferralChangedAt(db, item).as("deferral_change_at"),
							})
							.from(sql`(SELECT 1) AS deferral_change`);
						return change?.at ?? "";
					}
					return capacity.changedAt ?? "";
				},
			)),
		item,
		humanWait: Boolean(capacity.humanWait),
		ownerDelegated: capacity.ownerDelegated,
		attemptLimitAvailable: capacity.attemptLimitAvailable,
		latestTaskFailureId: capacity.latestTaskFailureId,
		unverifiedLandingAttemptId: capacity.unverifiedLandingAttemptId,
		settledResult: !capacity.settledResultFree,
		inheritedAuthority: await readinessInheritedAuthority(db, item, derivedAt),
		contractRefusal: await taskContractRefusal(db, item, derivedAt),
		derivedAt,
		activeAttemptId: capacity.activeAttemptId ?? undefined,
		reviewExecutorId: await currentReviewExecutor(db, item, derivedAt),
		openCheck: await openWorkCheck(db, item, derivedAt),
		blockingDependencyId: capacity.blockingDependencyId ?? undefined,
		waitsForChildren: capacity.waitsForChildren,
		hasResourceRequirement: Boolean(capacity.hasResourceRequirement),
		hasBudgetEnvelope: Boolean(capacity.hasBudgetEnvelope),
		availableCapabilities: params.availableCapabilities,
		approvalReceipts: capacity.approvalReceipts,
		runnerOwnerIds,
		budgetAdmissible: params.budgetAdmissible,
		spentCreditBudget,
		resourcesAvailable: params.resourcesAvailable,
	});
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
		/** Read exactly these accepted Work Items (at most 50); the cursor is ignored. */
		workItemIds?: readonly string[];
	},
): Promise<{
	data: WorkItemReadinessProjectionRow[];
	nextCursor: WorkItemReadinessProjectionCursor | null;
	hasMore: boolean;
	observedAt: string;
}> {
	const observedAt = params.observedAt ?? new Date().toISOString();
	const limit = Math.min(Math.max(1, Math.trunc(params.limit ?? 25)), 50);
	const workItems = coreTable(db, d1WorkItems);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItemRelations = coreTable(db, d1WorkItemRelations);
	const workResourceRequirements = coreTable(db, d1WorkResourceRequirements);
	const workBudgetEnvelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workApprovalDecisions = coreTable(db, d1WorkApprovalDecisions);
	// Postgres `enabled` is a real boolean; D1 stores it as 1/0.
	const enabledPredicate =
		coreStore(db) === "postgres"
			? sql`envelope.enabled`
			: sql`envelope.enabled=1`;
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
	const rows = await db
		.select({
			...selectedStoredColumns(db, d1WorkItems, workItemStoredColumns),
			waitsForChildren: workWaitsForChildren(db, workItems).as(
				"waits_for_children",
			),
			runBlockWait: workRunBlockWait(db, observedAt).as("run_block_wait"),
			reassignmentWait: reassignmentWait(db, observedAt).as(
				"reassignment_wait",
			),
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
			ownerDelegated: ownerWorkDelegation(db, workItems, observedAt).as(
				"owner_delegated",
			),
		})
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
				params.workItemIds
					? // bound-params: callers pass at most 50 ids, the projection's page cap.
						anyIds(db, workItems.id, [...params.workItemIds])
					: undefined,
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
		.limit(limit + 1);
	const hasMore = rows.length > limit;
	const items = rows.slice(0, limit).map(normalizeWorkItemRow);
	if (items.length === 0)
		return { data: [], nextCursor: null, hasMore: false, observedAt };

	const postgres = coreStore(db) === "postgres";
	async function readTogether<const T extends readonly PromiseLike<unknown>[]>(
		reads: T,
	): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
		const concurrency = postgres ? PG_READINESS_CONCURRENCY : reads.length;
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

	const itemIds = items.map((item) => item.id);
	// Explicit run blocks and lane retry waits take precedence over history.
	const historyIds = items.flatMap((item, index) =>
		(rows[index]?.runBlockWait ?? rows[index]?.laneRetryWait) == null
			? [item.id]
			: [],
	);
	const [attempts, dependencies, resources, envelopes, approvals, history] =
		await readTogether([
			db
				.select({
					workItemId: workAttempts.workItemId,
					id: workAttempts.id,
				})
				.from(workAttempts)
				.where(
					and(
						eq(workAttempts.orgId, params.orgId),
						// bound-params: itemIds is derived from this projection's max-50 page.
						anyIds(db, workAttempts.workItemId, itemIds),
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
						// bound-params: itemIds is derived from this projection's max-50 page.
						anyIds(db, workItemRelations.toWorkItemId, itemIds),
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
						// bound-params: itemIds is derived from this projection's max-50 page.
						anyIds(db, workResourceRequirements.workItemId, itemIds),
					),
				),
			db
				.select({ workItemId: workItems.id })
				.from(workItems)
				.where(
					and(
						eq(workItems.orgId, params.orgId),
						// bound-params: itemIds is derived from this projection's max-50 page.
						anyIds(db, workItems.id, itemIds),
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
						// bound-params: readiness pages cap itemIds at 50
						anyIds(db, workApprovalProposals.workItemId, itemIds),
						eq(workApprovalProposals.action, WORK_ADMISSION_APPROVAL_ACTION),
						eq(workApprovalProposals.status, "approved"),
						sql`${workApprovalProposals.expiresAt}>${observedAt}`,
					),
				)
				.limit(5001),
			historyIds.length
				? buildWorkDeferralHistoryStatement(db, params.orgId, historyIds)
				: Promise.resolve([]),
		]);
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
	const boundedApprovalRows = approvals.length > 5000 ? [] : approvals;
	const [approvalPolicy, spentCreditEnvelope] = await readTogether([
		getOrganizationApprovalPolicy(db, params.orgId),
		db
			.select({ one: sql`1` })
			.from(workBudgetEnvelopes)
			.where(
				and(
					eq(workBudgetEnvelopes.orgId, params.orgId),
					coreStore(db) === "postgres"
						? sql`${workBudgetEnvelopes.enabled}`
						: sql`${workBudgetEnvelopes.enabled}=1`,
					eq(workBudgetEnvelopes.currency, CREDIT_BUDGET_CURRENCY),
					eq(workBudgetEnvelopes.mode, "stop"),
					sql`${workBudgetEnvelopes.alertedPercent}>=100`,
				),
			)
			.limit(1)
			.execute(),
	]);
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
			reassignmentWait: rows[index]?.reassignmentWait,
			deferralWait:
				rows[index]?.runBlockWait ??
				rows[index]?.laneRetryWait ??
				(await workDeferralWait(
					db,
					item,
					observedAt,
					historyByItem.get(item.id) ?? [],
				)),
			item,
			ownerDelegated: Boolean(rows[index]?.ownerDelegated),
			attemptLimitAvailable: Boolean(rows[index]?.attemptLimitAvailable),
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
			reviewExecutorId: await currentReviewExecutor(db, item, observedAt),
			openCheck: await openWorkCheck(db, item, observedAt),
			blockingDependencyId: blockers.get(item.id),
			waitsForChildren: Boolean(rows[index]?.waitsForChildren),
			hasResourceRequirement: requirements.has(item.id),
			hasBudgetEnvelope: budgets.has(item.id),
			approvalReceipts: boundedApprovalRows,
			// The same used-up credit budget check readiness makes for one item.
			spentCreditBudget: spentCreditEnvelope.length
				? await findSpentCreditBudget(db, {
						orgId: params.orgId,
						workItemId: item.id,
					})
				: null,
			runnerOwnerIds: boundedApprovalRows.some(
				(row) => row.workItemId === item.id && row.deciderType === "user",
			)
				? await workRunnerOwnerIds(db, item, observedAt)
				: [],
		}),
	});
	const data: WorkItemReadinessProjectionRow[] = [];
	const rowConcurrency = postgres ? PG_READINESS_CONCURRENCY : items.length;
	for (const group of chunkForBoundParams(items, rowConcurrency)) {
		const offset = data.length;
		data.push(
			...(await readTogether(
				group.map((item, index) => projectItem(item, offset + index)),
			)),
		);
	}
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
