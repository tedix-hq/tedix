import { reopenedPlan } from "./reopened-plan";
import { repeatHandoff } from "@tedix/api-contract/utils/task-repeat";
import { isReopenedHold } from "@tedix/api-contract/schemas/work-execution";
import { workAttempts, workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import {
	type LaneDispatchPlan,
	isLaneReadyExecutorReference,
	laneDispatchModelRequirement,
} from "@tedix/api-contract/schemas/work-execution";
import { type WorkItemReviewPolicy } from "@tedix/api-contract/schemas/work-item-verification";
import { type WorkPlanningLabels } from "@tedix/api-contract/schemas/work-item-record";
import {
	type RuntimeAppProofTarget,
	type WorkExecutorReference,
} from "@tedix/api-contract/schemas/work-attempts";
import { and, eq, ne, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type {
	WorkItemAccountabilityPrincipalType,
	WorkItemClass,
	WorkItemKind,
	WorkItemPriority,
	WorkItemRiskLevel,
} from "../../schema/work-item-enums";
import { type WorkItem, workItemStoredColumns } from "../../schema/work-items";
import { normalizeWorkItemRow } from "./normalization";
import { tryWithdrawOutdatedQuestions } from "./outdated-questions";
import { keepTaskText, withoutAnswersIn } from "./task-text-originals";
import {
	ownerWorkApprovalStatements,
	planningApprovalVersion,
} from "./planning-approval";
import { TaskContractTermsSchema } from "@tedix/api-contract/schemas/task-contract-terms";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { cloudCheckProblem } from "./hand-in";
import {
	assertWorkReviewPolicyChange,
	normalizeWorkReviewPolicy,
} from "@tedix/db/queries/work-items/work-review-policy";
import {
	getScopedWorkItem,
	personStartHold,
	selectedStoredColumns,
	type WorkActor,
	WorkFactoryError,
} from "./factory-state";
import {
	WORK_ASSIGNED_EVENT_TYPE,
	workAssignmentPayload,
	lifecycleEventInsert,
	dispatchReceiptInsert,
	refusedWorkWriteReason,
} from "@tedix/db/queries/work-items/work-item-lifecycle-statements";

/** Specification fields an approval was given for; any change invalidates it. */
const APPROVED_SPECIFICATION_FIELDS = [
	"projectId",
	"workspaceId",
	"title",
	"description",
	"workKind",
	"objectiveId",
	"workClass",
	"purposeExceptionExpiresAt",
	"riskLevel",
	"priority",
	"accountableOwnerType",
	"accountableOwnerId",
	"stewardType",
	"stewardId",
	"requiredCapabilities",
	"requiredAuthorities",
	"dueDate",
	"deadline",
	"startAt",
	"durationDays",
	"delegationDepth",
	"maxAttempts",
	"rootWorkItemId",
	"rootGoal",
	"budgetShareMicros",
] as const;

/**
 * Lane planning (a laneDispatch state with no other change, or a repeat of
 * the current executor) is bookkeeping, not a new specification. Setting,
 * changing or clearing the exact executor+model requirement is a real
 * specification change: admission fences on the new revision.
 */
function isPlanningOnlyUpdate(
	prior: WorkItem,
	params: Partial<
		Record<(typeof APPROVED_SPECIFICATION_FIELDS)[number], unknown>
	> & {
		actor?: WorkActor;
		executorReference?: WorkExecutorReference;
		laneDispatch?: LaneDispatchPlan;
		doneLooksLike?: string;
	},
): boolean {
	const executorReference = params.executorReference;
	const priorPin = laneDispatchModelRequirement(prior.metadata?.laneDispatch);
	const nextPin =
		params.laneDispatch === undefined || params.actor?.type !== "user"
			? priorPin
			: laneDispatchModelRequirement(params.laneDispatch);
	return (
		params.doneLooksLike === undefined &&
		(params.laneDispatch !== undefined || executorReference !== undefined) &&
		(executorReference === undefined ||
			(executorReference.id === prior.executorId &&
				executorReference.type === prior.executorType)) &&
		JSON.stringify(nextPin ?? null) === JSON.stringify(priorPin ?? null) &&
		APPROVED_SPECIFICATION_FIELDS.every(
			(field) =>
				params[field] === undefined ||
				JSON.stringify(params[field]) === JSON.stringify(prior[field]),
		)
	);
}

export async function updateWorkItemSpecification(
	db: DbQueryClient,
	submitted: {
		orgId: string;
		workItemId: string;
		actor: WorkActor;
		executorReference?: WorkExecutorReference;
		laneDispatch?: LaneDispatchPlan;
		runtimeAppProof?: RuntimeAppProofTarget;
		/** Metadata labels; `null` clears one. */
		planning?: WorkPlanningLabels;
		/** Validated by the caller. */
		projectId?: string;
		workspaceId?: string | null;
		title?: string;
		description?: string | null;
		/** Replaces acceptanceContract.doneLooksLike; accepted Work only. */
		doneLooksLike?: string;
		/** Renews acceptanceContract.taskContract.deadline; accepted Work only. */
		taskContractDeadline?: string;
		/**
		 * With a deadline renewal: the parent run can no longer admit this child,
		 * so the owner takes it over as ordinary Work. Decided by the caller.
		 */
		adoptChildDelegation?: boolean;
		workKind?: WorkItemKind;
		objectiveId?: string | null;
		workClass?: WorkItemClass;
		purposeExceptionExpiresAt?: string | null;
		riskLevel?: WorkItemRiskLevel;
		reviewPolicy?: WorkItemReviewPolicy;
		priority?: WorkItemPriority;
		accountableOwnerType?: WorkItemAccountabilityPrincipalType | null;
		accountableOwnerId?: string | null;
		stewardType?: WorkItemAccountabilityPrincipalType | null;
		stewardId?: string | null;
		expectedWorkItemVersion?: number;
		requiredCapabilities?: string[];
		requiredAuthorities?: string[];
		dueDate?: string | null;
		deadline?: string | null;
		startAt?: string | null;
		/** Who hears that the person doing the task moved its dates. */
		datesToldTo?: string | null;
		durationDays?: number | null;
		delegationDepth?: number | null;
		maxAttempts?: number | null;
		rootWorkItemId?: string | null;
		rootGoal?: string | null;
		budgetShareMicros?: number | null;
		updatedAt?: string;
	},
): Promise<WorkItem> {
	const storeWorkAttempts = workAttempts;
	const storeWorkItems = workItems;
	const updatedAt = submitted.updatedAt ?? new Date().toISOString();
	const stored = await getScopedWorkItem(
		db,
		submitted.orgId,
		submitted.workItemId,
	);
	// Compared and stored as every reader sees them, so an editor that sends
	// back the text it was shown changes nothing.
	const params = { ...submitted, ...withoutAnswersIn(submitted) };
	const prior = { ...stored, ...withoutAnswersIn(stored) };
	if (
		repeatHandoff(prior.metadata) &&
		((params.dueDate !== undefined && params.dueDate !== prior.dueDate) ||
			(params.startAt !== undefined && params.startAt !== prior.startAt) ||
			params.planning?.repeats !== undefined ||
			(params.projectId !== undefined &&
				params.projectId !== prior.projectId) ||
			(params.workspaceId !== undefined &&
				params.workspaceId !== prior.workspaceId) ||
			(params.executorReference !== undefined &&
				(params.executorReference.type !== prior.executorType ||
					params.executorReference.id !== prior.executorId)))
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"This task’s handoff is confirmed. Finish it to open the first task in the new period.",
		);
	const originals = [
		...keepTaskText(db, { ...stored, id: params.workItemId }, updatedAt),
		...keepTaskText(
			db,
			{ ...submitted, id: params.workItemId, createdAt: updatedAt },
			updatedAt,
		),
	];
	assertWorkReviewPolicyChange(prior, params.reviewPolicy, params.actor);
	if (
		params.doneLooksLike !== undefined &&
		(prior.disposition !== "accepted" || !prior.acceptanceContract)
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Done-when can be changed only on accepted Work",
		);
	const priorTaskContract = TaskContractTermsSchema.safeParse(
		prior.acceptanceContract?.taskContract,
	);
	if (
		params.taskContractDeadline !== undefined &&
		(prior.disposition !== "accepted" || !priorTaskContract.success)
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Only accepted Work with a task contract has a deadline to renew",
		);
	const adoptedDelegation =
		params.taskContractDeadline !== undefined &&
		params.adoptChildDelegation &&
		isRecord(prior.metadata?.childDelegation)
			? prior.metadata.childDelegation
			: undefined;
	const acceptanceContract =
		prior.acceptanceContract &&
		(params.doneLooksLike !== undefined ||
			params.taskContractDeadline !== undefined)
			? {
					...prior.acceptanceContract,
					...(params.doneLooksLike !== undefined
						? { doneLooksLike: params.doneLooksLike }
						: {}),
					...(params.taskContractDeadline !== undefined &&
					priorTaskContract.success
						? {
								taskContract: {
									...priorTaskContract.data,
									deadline: params.taskContractDeadline,
								},
							}
						: {}),
				}
			: undefined;
	// Priority and planning labels order the queue; they are not a new
	// specification, so they keep the admission revision and any runner hold.
	const priorityOnly =
		(params.priority !== undefined || params.planning !== undefined) &&
		params.doneLooksLike === undefined &&
		params.taskContractDeadline === undefined &&
		params.executorReference === undefined &&
		params.laneDispatch === undefined &&
		APPROVED_SPECIFICATION_FIELDS.every(
			(field) =>
				field === "priority" ||
				params[field] === undefined ||
				JSON.stringify(params[field]) === JSON.stringify(prior[field]),
		);
	const requestedExecutor = params.executorReference;
	const cloudCheck =
		requestedExecutor &&
		(await cloudCheckProblem(db, prior, requestedExecutor));
	if (cloudCheck) throw new WorkFactoryError("NOT_READY", cloudCheck);
	const requestedDispatch =
		params.laneDispatch ??
		(requestedExecutor
			? {
					state: isLaneReadyExecutorReference(requestedExecutor)
						? ("ready" as const)
						: ("held" as const),
				}
			: undefined);
	const stopped = personStartHold(prior);
	if (stopped && requestedDispatch && params.actor.type !== "user")
		throw new WorkFactoryError(
			"NOT_READY",
			"A person must choose a new dispatch plan for this stopped run",
		);
	// Unrelated edits do not release a stopped run or a priority-only hold.
	const priorDispatch = prior.metadata?.laneDispatch as
		| LaneDispatchPlan
		| undefined;
	// Starting a reopened task keeps the runner pins the reopen kept.
	const reopenedStart =
		isReopenedHold(prior) && requestedDispatch?.state === "ready";
	const laneDispatch =
		(reopenedStart
			? reopenedPlan(priorDispatch, requestedDispatch)
			: undefined) ??
		requestedDispatch ??
		(!params.runtimeAppProof &&
		!stopped &&
		!priorityOnly &&
		prior.dispatchState === "held" &&
		priorDispatch?.reason
			? { state: "ready" as const }
			: undefined);
	// The model requirement is owner-controlled: a signed-in owner's plan write
	// sets, changes or clears it; any other actor's plan edits keep the pin the
	// owner set, so a runner's hold or reassign cannot drop the requirement.
	const modelRequirement =
		laneDispatch === undefined
			? undefined
			: params.actor.type === "user"
				? laneDispatchModelRequirement(laneDispatch)
				: laneDispatchModelRequirement(priorDispatch);
	const dispatch =
		prior.disposition === "accepted" && laneDispatch?.state === "ready";
	const projectMove =
		params.projectId !== undefined && params.projectId !== prior.projectId
			? { from: prior.projectId, to: params.projectId }
			: null;
	const workspaceMove =
		params.workspaceId !== undefined && params.workspaceId !== prior.workspaceId
			? { from: prior.workspaceId, to: params.workspaceId }
			: null;
	const receiptId = crypto.randomUUID();

	const planningOnly =
		priorityOnly ||
		(params.taskContractDeadline === undefined &&
			isPlanningOnlyUpdate(prior, params));
	const [approvalScope] = planningOnly
		? await db
				.select({
					version: planningApprovalVersion(db, prior).as("approval_version"),
				})
				.from(storeWorkItems)
				.where(
					and(
						eq(storeWorkItems.orgId, params.orgId),
						eq(storeWorkItems.id, params.workItemId),
					),
				)
				.limit(1)
		: [];
	const specificationUpdateId = crypto.randomUUID();
	// Work kept unfiled carries a marker; any move into a project
	// answers that, so the mark goes with it.
	const { needsProject, ...sortedMetadata } = prior.metadata ?? {};
	const clearNeedsProject = Boolean(projectMove?.to) && needsProject === true;
	const baseMetadata = clearNeedsProject ? sortedMetadata : prior.metadata;
	// An adopted child keeps its grant only as history.
	const { childDelegation: _adopted, ...adoptedMetadata } = baseMetadata ?? {};
	const planningLabels = Object.fromEntries(
		Object.entries(params.planning ?? {}).filter(
			([, value]) => value !== undefined,
		),
	);
	const planningChange = Object.fromEntries(
		Object.entries(planningLabels)
			.filter(
				([key, value]) =>
					JSON.stringify(prior.metadata?.[key] ?? null) !==
					JSON.stringify(value),
			)
			.map(([key, value]) => [
				key,
				{ from: prior.metadata?.[key] ?? null, to: value },
			]),
	);
	const changedFields = [
		...APPROVED_SPECIFICATION_FIELDS.filter(
			(field) =>
				params[field] !== undefined &&
				JSON.stringify(params[field]) !== JSON.stringify(prior[field]),
		),
		...(requestedExecutor &&
		(requestedExecutor.type !== prior.executorType ||
			requestedExecutor.id !== prior.executorId)
			? ["executorReference"]
			: []),
		...(params.laneDispatch !== undefined &&
		JSON.stringify(params.laneDispatch) !== JSON.stringify(priorDispatch)
			? ["laneDispatch"]
			: []),
		...(params.runtimeAppProof ? ["runtimeAppProof"] : []),
		...(params.doneLooksLike !== undefined &&
		params.doneLooksLike !== prior.acceptanceContract?.doneLooksLike
			? ["doneLooksLike"]
			: []),
		...(params.taskContractDeadline !== undefined &&
		params.taskContractDeadline !==
			(priorTaskContract.success ? priorTaskContract.data.deadline : undefined)
			? ["taskContractDeadline"]
			: []),
		...(params.reviewPolicy !== undefined &&
		normalizeWorkReviewPolicy(params.reviewPolicy) !== prior.reviewPolicy
			? ["reviewPolicy"]
			: []),
		...Object.keys(planningChange).map((field) => `planning.${field}`),
	];
	// The research kind was read from the accepted text. Once that text
	// changes it no longer holds, and the Work needs proof again.
	const restoreCoding =
		params.workKind === undefined &&
		prior.workKind === "research" &&
		prior.metadata?.noCodeOutcome === true &&
		changedFields.some(
			(field) =>
				field === "title" ||
				field === "description" ||
				field === "doneLooksLike",
		);
	if (restoreCoding) changedFields.push("workKind");
	const movedDates = (["dueDate", "startAt"] as const).filter((field) =>
		changedFields.includes(field),
	);
	const ownerChange =
		changedFields.includes("accountableOwnerType") ||
		changedFields.includes("accountableOwnerId")
			? {
					from: {
						type: prior.accountableOwnerType,
						id: prior.accountableOwnerId,
					},
					to: {
						type:
							params.accountableOwnerType === undefined
								? prior.accountableOwnerType
								: params.accountableOwnerType,
						id:
							params.accountableOwnerId === undefined
								? prior.accountableOwnerId
								: params.accountableOwnerId,
					},
				}
			: undefined;
	const updateMutation = db
		.update(storeWorkItems)
		.set({
			metadata: {
				...(adoptedDelegation
					? {
							...adoptedMetadata,
							ownerAdoptedDelegation: {
								...adoptedDelegation,
								adoptedAt: updatedAt,
								adoptedBy: params.actor.id,
							},
						}
					: baseMetadata),
				...(params.actor.type === "user" &&
				params.reviewPolicy !== undefined &&
				!prior.handedInAt &&
				!prior.reviewOfWorkItemId
					? { reviewSkippedByUser: params.reviewPolicy === "none" }
					: {}),
				...planningLabels,
				...(params.planning?.repeats
					? {
							repeatsSetBy:
								params.actor.type === "user" ? params.actor.id : null,
						}
					: {}),
				...(params.runtimeAppProof
					? {
							artifactKind: "runtime_app_revision",
							artifactRuntimeApp: params.runtimeAppProof,
						}
					: {}),
				// A person who names the tool keeps the task on it: routing and
				// failover move only Work that a person left to them, which
				// includes choosing "any-local".
				...(requestedExecutor && params.actor.type === "user"
					? { onlyExecutor: requestedExecutor.id !== "any-local" }
					: {}),
				specificationUpdateId,
				...(restoreCoding || params.workKind !== undefined
					? { noCodeOutcome: false }
					: {}),
				...(dispatch ? { laneDispatchReceiptId: receiptId } : {}),
				...(laneDispatch?.reason ||
				laneDispatch?.note ||
				laneDispatch?.score ||
				laneDispatch?.repository ||
				modelRequirement
					? {
							laneDispatch: {
								...(laneDispatch!.score === undefined
									? {}
									: { score: laneDispatch!.score }),
								...(laneDispatch!.reason
									? { reason: laneDispatch!.reason }
									: {}),
								...(laneDispatch!.note ? { note: laneDispatch!.note } : {}),
								...(laneDispatch!.repository
									? { repository: laneDispatch!.repository }
									: {}),
								...(modelRequirement
									? {
											executor: modelRequirement.executor,
											model: modelRequirement.model,
										}
									: {}),
							},
						}
					: laneDispatch
						? { laneDispatch: null }
						: {}),
			},
			executorType: requestedExecutor?.type,
			executorId: requestedExecutor?.id,
			dispatchState: laneDispatch?.state,
			delegationDepth: params.delegationDepth,
			maxAttempts: params.maxAttempts,
			rootWorkItemId: params.rootWorkItemId,
			rootGoal: params.rootGoal,
			budgetShareMicros: params.budgetShareMicros,
			projectId: projectMove?.to,
			workspaceId: workspaceMove?.to,
			title: params.title,
			description: params.description,
			acceptanceContract,
			workKind: restoreCoding ? "coding" : params.workKind,
			objectiveId: params.objectiveId,
			workClass: params.workClass,
			purposeExceptionExpiresAt: params.purposeExceptionExpiresAt,
			riskLevel: params.riskLevel,
			reviewPolicy: normalizeWorkReviewPolicy(params.reviewPolicy),
			priority: params.priority,
			accountableOwnerType: params.accountableOwnerType,
			accountableOwnerId: params.accountableOwnerId,
			stewardType: params.stewardType,
			stewardId: params.stewardId,
			requiredCapabilities: params.requiredCapabilities,
			requiredAuthorities: params.requiredAuthorities,
			dueDate: params.dueDate,
			deadline: params.deadline,
			startAt: params.startAt,
			durationDays: params.durationDays,
			admissionSpecRevision: planningOnly ? undefined : crypto.randomUUID(),
			updatedAt,
			version: sql`${storeWorkItems.version} + 1`,
		})
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				eq(storeWorkItems.id, params.workItemId),
				eq(
					storeWorkItems.version,
					params.expectedWorkItemVersion ?? prior.version,
				),
				eq(storeWorkItems.version, prior.version),
				requestedDispatch === undefined && !params.runtimeAppProof
					? undefined
					: sql`NOT EXISTS (
					SELECT 1 FROM ${storeWorkAttempts}
					WHERE ${storeWorkAttempts.orgId} = ${params.orgId}
					AND ${storeWorkAttempts.workItemId} = ${params.workItemId}
					AND ${storeWorkAttempts.runtimeState} IN ('queued', 'running', 'waiting', 'retrying')
					AND (${storeWorkAttempts.expiresAt} IS NULL OR ${storeWorkAttempts.expiresAt} > ${updatedAt})
				)`,
				ne(storeWorkItems.disposition, "completed"),
				ne(storeWorkItems.disposition, "cancelled"),
			),
		)
		.returning(selectedStoredColumns(workItems, workItemStoredColumns));
	const updateEvent = lifecycleEventInsert(db, {
		orgId: params.orgId,
		workItemId: params.workItemId,
		disposition: prior.disposition,
		expectedVersion: prior.version + 1,
		specificationUpdateId,
		eventType: "work.specification_updated",
		actor: params.actor,
		occurredAt: updatedAt,
		payload: {
			ownerStarted:
				dispatch && Boolean(requestedExecutor || params.laneDispatch),
			...(projectMove ? { projectMove } : {}),
			...(workspaceMove ? { workspaceMove } : {}),
			changedFields,
			...(ownerChange ? { ownerChange } : {}),
			...(params.runtimeAppProof
				? { runtimeAppProof: params.runtimeAppProof }
				: {}),
			...(params.priority !== undefined && params.priority !== prior.priority
				? { priority: { from: prior.priority, to: params.priority } }
				: {}),
			...(movedDates.length
				? {
						dates: Object.fromEntries(
							movedDates.map((field) => [
								field,
								{ from: prior[field] ?? null, to: params[field] ?? null },
							]),
						),
						...(params.datesToldTo ? { datesToldTo: params.datesToldTo } : {}),
					}
				: {}),
			...(Object.keys(planningChange).length
				? { planning: planningChange }
				: {}),
			...(params.doneLooksLike !== undefined
				? {
						doneLooksLike: {
							from: prior.acceptanceContract?.doneLooksLike ?? null,
							to: params.doneLooksLike,
						},
					}
				: {}),
			...(params.taskContractDeadline !== undefined && priorTaskContract.success
				? {
						taskContractDeadline: {
							from: priorTaskContract.data.deadline,
							to: params.taskContractDeadline,
						},
						...(adoptedDelegation ? { adoptedChildDelegation: true } : {}),
					}
				: {}),
			...(planningOnly
				? {
						planningApproval: {
							fromVersion: approvalScope?.version ?? prior.version,
							toVersion: prior.version + 1,
							admissionSpecRevision: prior.admissionSpecRevision,
						},
					}
				: {}),
		},
	});
	const reassignedTo =
		requestedExecutor &&
		(requestedExecutor.type !== prior.executorType ||
			requestedExecutor.id !== prior.executorId)
			? requestedExecutor
			: null;
	// Approval proposals are immutable and remain bound to their reviewed version.
	const [updatedRows] = await db.batch([
		updateMutation,
		updateEvent,
		...originals,
		// The caller has authorized this person's edit; Work can also belong to
		// a tedi or be edited by another admin.
		...(params.actor.type === "user" &&
		(params.startAt === null || reassignedTo)
			? [
					db
						.update(workInteractions)
						.set({
							status: "cancelled",
							cancelledAt: updatedAt,
							resolutionFence: crypto.randomUUID(),
							version: sql`${workInteractions.version} + 1`,
						})
						.where(
							and(
								eq(workInteractions.orgId, params.orgId),
								eq(workInteractions.workItemId, prior.id),
								eq(workInteractions.status, "open"),
								eq(workInteractions.kind, "handoff"),
								eq(workInteractions.creatorType, "system"),
								eq(workInteractions.source, "work-run-block"),
								sql`${workInteractions.prompt} LIKE 'Waiting for an executor with %'`,
								sql`EXISTS (SELECT FROM ${workItems} w WHERE w.org_id = ${params.orgId}
							AND w.id = ${prior.id} AND w.metadata->>'specificationUpdateId' = ${specificationUpdateId})`,
							),
						),
				]
			: []),
		...(reassignedTo
			? [
					lifecycleEventInsert(db, {
						orgId: params.orgId,
						workItemId: params.workItemId,
						disposition: prior.disposition,
						expectedVersion: prior.version + 1,
						specificationUpdateId,
						eventType: WORK_ASSIGNED_EVENT_TYPE,
						actor: params.actor,
						occurredAt: updatedAt,
						payload: workAssignmentPayload(reassignedTo, prior),
					}),
				]
			: []),
		...(priorityOnly
			? []
			: ownerWorkApprovalStatements(
					db,
					{
						...prior,
						version: prior.version + 1,
						riskLevel: params.riskLevel ?? prior.riskLevel,
					},
					updatedAt,
				)),
		...(dispatch
			? [
					dispatchReceiptInsert(
						db,
						prior,
						String(requestedExecutor?.id ?? prior.executorId),
						updatedAt,
						receiptId,
					),
				]
			: []),
	]);
	const item = updatedRows[0];
	if (!item)
		throw new WorkFactoryError(
			"NOT_READY",
			await refusedWorkWriteReason(db, {
				orgId: params.orgId,
				workItemId: params.workItemId,
				expectedVersion: params.expectedWorkItemVersion ?? prior.version,
				at: updatedAt,
				terminal: "Terminal work specifications are immutable",
				action: "edited",
			}),
		);
	// A question that cites the task before this edit can no longer be answered.
	await tryWithdrawOutdatedQuestions(db, {
		orgId: params.orgId,
		citesWorkItemId: params.workItemId,
	});
	return normalizeWorkItemRow(item);
}

/** The filing fields an undo restores exactly, including explicit nulls. */
export interface WorkItemFiling {
	projectId: string | null;
	objectiveId: string | null;
	workClass: WorkItemClass | null;
	purposeExceptionExpiresAt: string | null;
}

/**
 * Undo for filing changes (project move, purpose repair). Writes the supplied
 * values verbatim, nulls included, behind the exact-version fence. Refuses
 * terminal Work and Work with a live Attempt, so an admitted Attempt never
 * sees its purpose change underneath it. Rotates the admission specification
 * revision and appends a `work.filing_restored` event holding both sides.
 * The caller validates that the project and objective belong to the org.
 */
export async function restoreWorkItemFiling(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		actor: WorkActor;
		expectedWorkItemVersion: number;
		filing: WorkItemFiling;
		updatedAt?: string;
	},
): Promise<WorkItem> {
	const storeWorkAttempts = workAttempts;
	const storeWorkItems = workItems;
	const updatedAt = params.updatedAt ?? new Date().toISOString();
	const prior = await getScopedWorkItem(db, params.orgId, params.workItemId);
	const specificationUpdateId = crypto.randomUUID();
	const pick = (item: WorkItemFiling) => ({
		projectId: item.projectId,
		objectiveId: item.objectiveId,
		workClass: item.workClass,
		purposeExceptionExpiresAt: item.purposeExceptionExpiresAt,
	});
	const update = db
		.update(storeWorkItems)
		.set({
			metadata: { ...prior.metadata, specificationUpdateId },
			...params.filing,
			admissionSpecRevision: crypto.randomUUID(),
			updatedAt,
			version: sql`${storeWorkItems.version} + 1`,
		})
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				eq(storeWorkItems.id, params.workItemId),
				eq(storeWorkItems.version, params.expectedWorkItemVersion),
				ne(storeWorkItems.disposition, "completed"),
				ne(storeWorkItems.disposition, "cancelled"),
				sql`NOT EXISTS (
					SELECT 1 FROM ${storeWorkAttempts}
					WHERE ${storeWorkAttempts.orgId} = ${params.orgId}
					AND ${storeWorkAttempts.workItemId} = ${params.workItemId}
					AND ${storeWorkAttempts.runtimeState} IN ('queued', 'running', 'waiting', 'retrying')
					AND (${storeWorkAttempts.expiresAt} IS NULL OR ${storeWorkAttempts.expiresAt} > ${updatedAt})
				)`,
			),
		)
		.returning(selectedStoredColumns(workItems, workItemStoredColumns));
	const event = lifecycleEventInsert(db, {
		orgId: params.orgId,
		workItemId: params.workItemId,
		disposition: prior.disposition,
		expectedVersion: params.expectedWorkItemVersion + 1,
		specificationUpdateId,
		eventType: "work.filing_restored",
		actor: params.actor,
		occurredAt: updatedAt,
		payload: { from: pick(prior), to: pick(params.filing) },
	});
	const [rows] = await db.batch([update, event]);
	const item = rows[0];
	if (!item)
		throw new WorkFactoryError(
			"NOT_READY",
			"Filing can be restored only on open Work with no live Attempt, at the expected version",
		);
	return normalizeWorkItemRow(item);
}
