import { coreTable } from "../../core-store/client";
import { workAcceptanceLabels } from "./acceptance-labels";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import { coreStore, jsonRead } from "../../core-store/dialect";
import { and, eq, sql } from "drizzle-orm";
import { TaskContractTermsSchema } from "@tedix/api-contract/schemas/task-contract-terms";
import { assertChildTaskContract } from "@tedix/api-contract/utils/task-contract-terms";
import { getAdmittedTaskContract } from "./task-contract";
import {
	LaneExecutionPolicySchema,
	WORK_DELEGATION_DEFAULTS,
} from "@tedix/api-contract/schemas/lane-execution";
import {
	capApprovalMode,
	type ApprovalMode,
} from "@tedix/api-contract/schemas/workspace-agent-access";
import type { CreateWorkItemInput } from "@tedix/api-contract/schemas/work-item-input";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbQueryClient } from "../../query-client";
import { workAttempts } from "../../schema/work-attempts";
import { workEvents } from "../../schema/work-events";
import {
	workItemRelations,
	workItems,
	workItemStoredColumns,
	type WorkItem,
} from "../../schema/work-items";
import {
	workAdmissions,
	workResourceRequirements,
} from "../../schema/work-factory";
import { workCaseItems } from "../../schema/work-cases";
import { organizations } from "../../schema/organizations";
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

/** SQLite names the column in the message; Postgres (23502) reports it on the error or a wrapped cause. */
function isTitleNotNullViolation(error: unknown) {
	for (let depth = 0, current = error; current && depth < 5; depth++) {
		const { message, code, column, column_name, cause } = current as {
			message?: unknown;
			code?: unknown;
			column?: unknown;
			column_name?: unknown;
			cause?: unknown;
		};
		const text =
			typeof message === "string"
				? message
				: current instanceof Error
					? ""
					: String(current);
		if (
			/NOT NULL constraint failed:[^\n]*\btitle\b/i.test(text) ||
			/null value in column "title"\b[^\n]*violates not-null constraint/i.test(
				text,
			) ||
			(code === "23502" && (column === "title" || column_name === "title"))
		)
			return true;
		current = cause;
	}
	return false;
}

/** A lane may configure more, but a delegation tree never exceeds this many descendants. */
const MAX_DELEGATED_DESCENDANTS = 12;

export async function createChildWorkItem(
	db: DbQueryClient,
	p: {
		input: CreateWorkItemInput;
		parent: WorkItem;
		actor: WorkActor;
		externalSessionKey?: string;
		now: string;
	},
): Promise<WorkItem | null> {
	const storeWorkAttempts = coreTable(db, workAttempts);
	const storeWorkAdmissions = coreTable(db, workAdmissions);
	const storeOrganizations = coreTable(db, organizations);
	const storeWorkItems = coreTable(db, workItems);
	const storeWorkResourceRequirements = coreTable(db, workResourceRequirements);
	const storeWorkCaseItems = coreTable(db, workCaseItems);
	const storeWorkItemRelations = coreTable(db, workItemRelations);
	const storeWorkEvents = coreTable(db, workEvents);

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
	if (
		parent.disposition !== "accepted" ||
		!parent.acceptanceContract ||
		!attempt.admissionId
	)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Child Work requires an admitted parent Attempt",
		);
	const admission = (
		await db
			.select()
			.from(storeWorkAdmissions)
			.where(
				and(
					eq(storeWorkAdmissions.id, attempt.admissionId),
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
	const parentContract = await getAdmittedTaskContract(db, attempt);
	if (!parentContract)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Parent has no admitted task contract",
		);
	const parsedContract = TaskContractTermsSchema.safeParse(
		p.input.taskContract,
	);
	if (!parsedContract.success)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"task_contract_required: Child Work requires complete taskContract terms",
		);
	const childContract = parsedContract.data;
	try {
		assertChildTaskContract(parentContract, childContract);
	} catch (error) {
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			error instanceof Error ? error.message : "Invalid child task contract",
		);
	}
	if (Date.parse(childContract.deadline) <= Date.parse(p.now))
		throw new WorkControlError("NOT_ELIGIBLE", "Task deadline elapsed");
	const root = ancestors.at(-1)!;
	const lane =
		parent.metadata?.laneExecution === undefined
			? undefined
			: LaneExecutionPolicySchema.parse({
					...(parent.metadata?.laneExecution as object),
					delegationDepth: parent.delegationDepth,
					maxAttempts: parent.maxAttempts,
				});
	const rootLane = root.metadata?.laneExecution as
		| {
				maxDelegationDepth?: number;
				maxDescendants?: number;
				approvalMode?: ApprovalMode;
		  }
		| undefined;
	const maxDepth =
		rootLane?.maxDelegationDepth ?? WORK_DELEGATION_DEFAULTS.maxDelegationDepth;
	const maxDescendants = Math.min(
		rootLane?.maxDescendants ?? WORK_DELEGATION_DEFAULTS.maxDescendants,
		lane?.maxDescendants ?? WORK_DELEGATION_DEFAULTS.maxDescendants,
		MAX_DELEGATED_DESCENDANTS,
	);
	if (
		ancestors.length > Math.min(maxDepth, lane?.maxDelegationDepth ?? maxDepth)
	)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Work delegation depth exhausted",
		);
	const input = p.input;
	if (
		input.requiredCapabilities.some(
			(c) => !parent.requiredCapabilities.includes(c),
		) ||
		input.requiredAuthorities.some(
			(c) => !parent.requiredAuthorities.includes(c),
		) ||
		(input.projectId && input.projectId !== parent.projectId) ||
		(input.accountableOwnerId &&
			input.accountableOwnerId !== parent.accountableOwnerId) ||
		(input.accountableOwnerType &&
			input.accountableOwnerType !== parent.accountableOwnerType)
	)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Child Work cannot exceed its parent's risk, capabilities, authorities or ownership",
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
	const id = crypto.randomUUID();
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
	const rootLock =
		coreStore(db) === "postgres"
			? (
					rootQuery as typeof rootQuery & {
						for(strength: "update"): typeof rootQuery;
					}
				).for("update")
			: rootQuery;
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
				AND (SELECT coalesce(sum(${jsonRead(db, sql`allocation.payload`, ["taskContract", "budget", "maxTokens"], "number")}),0) FROM work_events allocation JOIN work_items child ON child.id=allocation.id AND child.org_id=allocation.org_id WHERE child.org_id=${parent.orgId} AND child.parent_work_item_id=${parent.id}) + ${childContract.budget.maxTokens} <= ${parentContract.budget.maxTokens}
				AND (SELECT coalesce(sum(${jsonRead(db, sql`allocation.payload`, ["taskContract", "budget", "maxCostUsd"], "number")}),0) FROM work_events allocation JOIN work_items child ON child.id=allocation.id AND child.org_id=allocation.org_id WHERE child.org_id=${parent.orgId} AND child.parent_work_item_id=${parent.id}) + ${childContract.budget.maxCostUsd} <= ${parentContract.budget.maxCostUsd}
				THEN ${input.title} ELSE NULL END`,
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
				.returning(selectedStoredColumns(db, workItems, workItemStoredColumns)),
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
						id: (coreStore(db) === "postgres"
							? sql<string>`gen_random_uuid()::text`
							: sql<string>`lower(hex(randomblob(16)))`
						).as("id"),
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
		])
		.catch((error: unknown) => {
			// The guarded title is NULL when the parent's grant or the descendant
			// budget changed between validation and this atomic batch.
			if (isTitleNotNullViolation(error))
				throw new WorkControlError(
					"NOT_ELIGIBLE",
					"Parent delegation or descendant limits changed during creation",
				);
			throw error;
		});
	announceCommittedWorkItemChange(parent.orgId, id);
	return normalizeWorkItemRow(rows[0]!);
}
