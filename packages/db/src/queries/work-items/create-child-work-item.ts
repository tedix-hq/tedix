import { keepTaskText } from "./task-text-originals";
import { jsonRead } from "../../core-store/pg-sql";
import { organizations } from "../../schema-pg/tables/access";
import {
	workAdmissions,
	workAttempts,
	workCaseItems,
	workEvents,
	workItemRelations,
	workItems,
	workResourceRequirements,
} from "../../schema-pg/tables/work";
import { workAcceptanceLabels } from "./acceptance-labels";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import { and, eq, sql } from "drizzle-orm";
import { getAdmittedTaskContract } from "./task-contract";
import { WORK_DELEGATION_DEFAULTS } from "@tedix/api-contract/schemas/lane-execution";
import {
	capApprovalMode,
	type ApprovalMode,
} from "@tedix/api-contract/schemas/workspace-agent-access";
import type { CreateWorkItemInput } from "@tedix/api-contract/schemas/work-item-input";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbQueryClient } from "../../query-client";
import { workItemStoredColumns, type WorkItem } from "../../schema/work-items";
import { getWorkItemsByIds } from "@tedix/db/queries/work-items/work-item-reads";
import { workAssignmentPayload } from "@tedix/db/queries/work-items/work-item-lifecycle-statements";
import { selectedStoredColumns, type WorkActor } from "./factory-state";
import { WorkControlError } from "./factory-validation";
import { normalizeWorkItemRow } from "./normalization";
import { WORK_RISK_RANK } from "./child-delegation-authority";
import {
	workDelegationAncestors,
	workTreeContains,
} from "./child-delegation-tree";

import {
	requireParentAdmissionId,
	rethrowChildWorkItemInsertError,
	validateChildDelegation,
	validateChildTaskContract,
} from "./child-work-item-validation";

export async function createChildWorkItem(
	db: DbQueryClient,
	p: {
		/** The row id a keyed create asks for. */
		id?: string;
		input: CreateWorkItemInput;
		parent: WorkItem;
		actor: WorkActor;
		externalSessionKey?: string;
		now: string;
	},
): Promise<WorkItem | null> {
	const storeWorkAttempts = workAttempts;
	const storeWorkAdmissions = workAdmissions;
	const storeOrganizations = organizations;
	const storeWorkItems = workItems;
	const storeWorkResourceRequirements = workResourceRequirements;
	const storeWorkCaseItems = workCaseItems;
	const storeWorkItemRelations = workItemRelations;
	const storeWorkEvents = workEvents;

	if (p.actor.type !== "external_agent" && p.actor.type !== "tedi") return null;
	const parent = p.parent;
	const attempt = (
		await db
			.select()
			.from(storeWorkAttempts)
			.where(
				and(
					eq(storeWorkAttempts.orgId, parent.orgId),
					eq(storeWorkAttempts.workItemId, parent.id),
					eq(storeWorkAttempts.executorType, p.actor.type),
					eq(storeWorkAttempts.executorId, p.actor.id),
					p.actor.sessionId
						? eq(storeWorkAttempts.executorSessionId, p.actor.sessionId)
						: undefined,
					p.externalSessionKey
						? eq(storeWorkAttempts.externalSessionKey, p.externalSessionKey)
						: undefined,
					eq(storeWorkAttempts.runtimeState, "running"),
					sql`${storeWorkAttempts.expiresAt}>${p.now}`,
				),
			)
			.limit(1)
	)[0];
	if (!attempt) return null;
	const admissionId = requireParentAdmissionId(parent, attempt);
	const admission = (
		await db
			.select()
			.from(storeWorkAdmissions)
			.where(
				and(
					eq(storeWorkAdmissions.id, admissionId),
					eq(storeWorkAdmissions.orgId, parent.orgId),
					eq(storeWorkAdmissions.workItemId, parent.id),
					eq(
						storeWorkAdmissions.admissionSpecRevision,
						parent.admissionSpecRevision,
					),
					eq(storeWorkAdmissions.decision, "admitted"),
				),
			)
			.limit(1)
	)[0];
	if (!admission)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"The parent's admitted specification changed",
		);
	const predecessors = [...new Set(p.input.blockedByWorkItemIds ?? [])];
	if (
		predecessors.length &&
		(await getWorkItemsByIds(db, { orgId: parent.orgId, ids: predecessors }))
			.length !== predecessors.length
	)
		throw new WorkControlError(
			"NOT_FOUND",
			"Child predecessor is outside this organization",
		);
	const ancestors = await workDelegationAncestors(db, parent);
	const input = p.input;
	const { parentContract, childContract } = validateChildTaskContract(
		await getAdmittedTaskContract(db, attempt),
		input.taskContract,
		p.now,
	);
	const { root, lane, rootLane, maxDescendants } = validateChildDelegation(
		parent,
		ancestors,
		input,
	);
	const org = (
		await db
			.select({ metadata: storeOrganizations.metadata })
			.from(storeOrganizations)
			.where(eq(storeOrganizations.id, parent.orgId))
			.limit(1)
	)[0];
	const inheritedMode =
		(
			parent.metadata?.childDelegation as
				| { approvalMode?: ApprovalMode }
				| undefined
		)?.approvalMode ??
		lane?.approvalMode ??
		rootLane?.approvalMode ??
		WORK_DELEGATION_DEFAULTS.approvalMode;
	const mode = capApprovalMode(
		capApprovalMode(
			inheritedMode,
			lane?.approvalMode ?? WORK_DELEGATION_DEFAULTS.approvalMode,
		),
		org?.metadata?.workDelegation?.approvalMode ??
			WORK_DELEGATION_DEFAULTS.approvalMode,
	);
	const accepted = mode === "auto";
	const childExecutorType =
		input.executorReference?.type ?? parent.executorType;
	const childExecutorId = input.executorReference?.id ?? parent.executorId;
	const id = p.id ?? crypto.randomUUID();
	const metadata: Record<string, JsonValue> = {
		...input.metadata,
		...(lane
			? {
					laneExecution: {
						...(parent.metadata?.laneExecution as Record<string, JsonValue>),
						approvalMode: mode,
						executors: lane.executors.filter((e) => {
							const maker = lane.executors.find(
								(allowed) =>
									allowed.principalType === attempt.executorType &&
									allowed.principalId === attempt.executorId,
							);
							return (
								maker &&
								e.capabilities.every((c) => maker.capabilities.includes(c))
							);
						}),
					},
				}
			: {}),
		childDelegation: {
			parentAttemptId: attempt.id,
			parentRevision: parent.admissionSpecRevision,
			rootId: root.id,
			approvalMode: mode,
		},
	};
	delete metadata.executor;
	delete metadata.laneDispatch;
	delete metadata.ownerAdoptedDelegation;
	const rootQuery = db
		.select({ id: storeWorkItems.id })
		.from(storeWorkItems)
		.where(
			and(
				eq(storeWorkItems.orgId, parent.orgId),
				eq(storeWorkItems.id, root.id),
			),
		);
	// PostgreSQL must serialize descendant allocations before the next statement reads their totals.
	const rootLock = (
		rootQuery as typeof rootQuery & {
			for(strength: "update"): typeof rootQuery;
		}
	).for("update");
	const [, rows] = await db
		.batch([
			rootLock,
			db
				.insert(storeWorkItems)
				.values({
					id,
					orgId: parent.orgId,
					// The NOT NULL title makes a stale grant or concurrent descendant overflow roll back the entire batch.
					title: sql`CASE WHEN EXISTS (SELECT 1 FROM work_attempts a JOIN work_items p ON p.id=a.work_item_id AND p.org_id=a.org_id JOIN work_admissions grant_receipt ON grant_receipt.id=a.admission_id AND grant_receipt.admission_spec_revision=p.admission_spec_revision
				WHERE a.id=${attempt.id} AND a.expires_at>${p.now} AND a.runtime_state='running' AND p.version=${parent.version} AND p.disposition='accepted')
				AND (SELECT count(*) FROM work_items WHERE ${workTreeContains(parent.orgId, root.id, sql`id`)}) <= ${maxDescendants}
				AND (SELECT coalesce(sum(${jsonRead(sql`allocation.payload`, ["taskContract", "budget", "maxTokens"], "number")}),0) FROM work_events allocation JOIN work_items child ON child.id=allocation.id AND child.org_id=allocation.org_id WHERE child.org_id=${parent.orgId} AND child.parent_work_item_id=${parent.id}) + ${childContract.budget.maxTokens} <= ${parentContract.budget.maxTokens}
				AND (SELECT coalesce(sum(${jsonRead(sql`allocation.payload`, ["taskContract", "budget", "maxCostUsd"], "number")}),0) FROM work_events allocation JOIN work_items child ON child.id=allocation.id AND child.org_id=allocation.org_id WHERE child.org_id=${parent.orgId} AND child.parent_work_item_id=${parent.id}) + ${childContract.budget.maxCostUsd} <= ${parentContract.budget.maxCostUsd}
				THEN ${sql.param(input.title, storeWorkItems.title)} ELSE NULL END`,
					description: input.description,
					workKind: input.workKind,
					riskLevel:
						WORK_RISK_RANK[input.riskLevel] <= WORK_RISK_RANK[parent.riskLevel]
							? input.riskLevel
							: parent.riskLevel,
					requiredCapabilities: input.requiredCapabilities,
					requiredAuthorities: input.requiredAuthorities,
					accountableOwnerType: parent.accountableOwnerType,
					accountableOwnerId: parent.accountableOwnerId,
					stewardType: parent.stewardType,
					stewardId: parent.stewardId,
					objectiveId: parent.objectiveId,
					workClass: parent.workClass,
					purposeExceptionExpiresAt: parent.purposeExceptionExpiresAt,
					projectId: parent.projectId,
					parentWorkItemId: parent.id,
					rootWorkItemId: root.id,
					executorType: childExecutorType,
					executorId: childExecutorId,
					dispatchState: "ready",
					delegationDepth: (parent.delegationDepth ?? 0) + 1,
					maxAttempts:
						parent.maxAttempts ?? WORK_DELEGATION_DEFAULTS.maxAttempts,
					priority: input.priority,
					disposition: accepted ? "accepted" : "proposed",
					acceptanceContract: {
						version: 1,
						doneLooksLike: childContract.goal,
						taskContract: childContract,
					},
					acceptedAt: accepted ? p.now : null,
					metadata: accepted
						? {
								...metadata,
								...workAcceptanceLabels(input, childContract.goal),
							}
						: metadata,
					admissionSpecRevision: crypto.randomUUID(),
					createdAt: p.now,
					sourceIntentId: input.sourceIntentId,
					startAt: input.startAt,
				})
				.returning(selectedStoredColumns(workItems, workItemStoredColumns)),
			db.insert(storeWorkResourceRequirements).select(
				db
					.select({
						orgId: storeWorkResourceRequirements.orgId,
						workItemId: sql<string>`${id}`.as("work_item_id"),
						resourceKey: storeWorkResourceRequirements.resourceKey,
						quantity: storeWorkResourceRequirements.quantity,
						createdAt: sql<string>`${p.now}`.as("created_at"),
						updatedAt: sql<string>`${p.now}`.as("updated_at"),
					})
					.from(storeWorkResourceRequirements)
					.where(
						and(
							eq(storeWorkResourceRequirements.orgId, parent.orgId),
							eq(storeWorkResourceRequirements.workItemId, parent.id),
						),
					),
			),
			db.insert(storeWorkCaseItems).select(
				db
					.select({
						id: sql<string>`gen_random_uuid()::text`.as("id"),
						orgId: storeWorkCaseItems.orgId,
						caseId: storeWorkCaseItems.caseId,
						workItemId: sql<string>`${id}`.as("work_item_id"),
						discoveredAt: sql<string>`${p.now}`.as("discovered_at"),
					})
					.from(storeWorkCaseItems)
					.where(
						and(
							eq(storeWorkCaseItems.orgId, parent.orgId),
							eq(storeWorkCaseItems.workItemId, parent.id),
						),
					),
			),
			...(input.blockedByWorkItemIds?.length
				? [
						db.insert(storeWorkItemRelations).values(
							[...new Set(input.blockedByWorkItemIds)].map((predecessor) => ({
								id: crypto.randomUUID(),
								orgId: parent.orgId,
								fromWorkItemId: predecessor,
								toWorkItemId: id,
								relationType: "blocks" as const,
								createdAt: p.now,
							})),
						),
					]
				: []),
			db.insert(storeWorkEvents).values({
				id,
				orgId: parent.orgId,
				workItemId: id,
				eventType: accepted ? "work.accepted" : "work.created",
				actorType: p.actor.type,
				actorId: p.actor.id,
				actorSessionId: p.actor.sessionId,
				payload: {
					parentAttemptId: attempt.id,
					rootId: root.id,
					taskContract: childContract,
					...(childExecutorType && childExecutorId
						? workAssignmentPayload({
								type: childExecutorType,
								id: childExecutorId,
							})
						: {}),
				},
				occurredAt: p.now,
			}),
			...keepTaskText(
				db,
				{
					id,
					orgId: parent.orgId,
					title: input.title,
					description: input.description,
					doneLooksLike: childContract.goal,
					createdAt: p.now,
				},
				p.now,
			),
		])
		.catch(rethrowChildWorkItemInsertError);
	announceCommittedWorkItemChange(parent.orgId, id);
	return normalizeWorkItemRow(rows[0]!);
}
