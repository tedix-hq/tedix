import {
	LEGACY_T3_EXECUTOR,
	storedExecutorName,
} from "@tedix/api-contract/utils/legacy-executor-name";
import { storedWorkExecutorReference } from "@tedix/api-contract/schemas/work-items";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import {
	canonicalSettlementMetadata,
	createCommitResolver,
} from "@tedix/db/queries/git-commit-aliases";
import { CREDIT_BUDGET_CURRENCY } from "@tedix/db/schema/work-factory";
import { estimateObservedWorkCost } from "@tedix/db/queries/work-items/attempt-outcomes";
import { ScoredRoutingChoiceSchema } from "@tedix/api-contract/schemas/routing-mode";
import { walletRpc } from "../../../lib/wallet-rpc";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { grantLaneAttempt } from "@tedix/db/queries/work-items/lane-attempt-grants";
import { isOrganizationOwnerLeadAgent } from "@tedix/db/queries/work-items/delegated-approvals";
import { getRunnerChecks } from "@tedix/db/queries/runner-policy";
import { ownerOnlyCompletionProblem } from "@tedix/db/queries/work-items/hand-in";
import { hasRecoveredCommitCustody } from "./recovered-commit-custody";
import { verifiedImplementationCloseout } from "./implementation-closeout";
import {
	normalizeNativeStewardCloseoutInput,
	assertNativeStewardCloseout,
	prepareNativeStewardCloseout,
} from "./delegated-closeout";
import { recordObservedLearningInteraction } from "../../../services/learning-interaction-recorder";
import {
	assertValidWorkItemProject,
	purposeBoundingParent,
	requireOrgObjective,
	resolveWorkItemPurpose,
	WorkItemProjectError,
	WorkItemPurposeError,
	WORK_ITEM_PURPOSE_EXCEPTION_MAX_MS,
} from "@tedix/db/queries/work-items/purpose";
import { taskContractRefusal } from "@tedix/db/queries/work-items/task-contract";
import { inheritedChildAuthority } from "@tedix/db/queries/work-items/child-delegation";
import {
	WorkAttemptCliRowSchema,
	WorkAttemptSettlementSchema,
	WorkEvidenceCliRowSchema,
	WorkEventCliRowSchema,
	ListWorkAttemptCliProjectionResultSchema,
	ListWorkEvidenceCliProjectionResultSchema,
	ListWorkEventCliProjectionResultSchema,
} from "@tedix/api-contract/schemas/work-items";
import {
	getAuthoritativeWorkItemAttempt,
	getRecordedWorkItemAttempt,
	getWorkAttemptRepositoryAdmission,
	heartbeatWorkItemAttempt,
	listWorkItemAttemptPages,
	listWorkItemAttempts,
	recordWorkAttemptRepository,
	settleWorkItemAttempt,
	startWorkItemAttempt,
} from "@tedix/db/queries/work-items/attempts";
import {
	acceptWorkItem,
	cancelWorkItem,
	completeWorkItem,
	restoreWorkItemFiling,
	updateWorkItemSpecification,
} from "@tedix/db/queries/work-items/crud";
import {
	getWorkItemEvidence,
	listWorkItemEvidence,
	submitWorkItemEvidence,
} from "@tedix/db/queries/work-items/evidence";
import { listWorkItemEvents } from "@tedix/db/queries/work-items/events";
import {
	deriveWorkItemReadiness,
	hasLaneResultHold,
	readWorkItemReadiness,
	type WorkItemReadinessResult,
	type WorkItemReadinessGateName,
} from "@tedix/db/queries/work-items/readiness";
import {
	getWorkAdmissionSpecification,
	replaceWorkAdmissionSpecification,
	WorkAdmissionError,
	WorkAdmissionSpecificationError,
	type WorkAdmissionRejectionCode,
} from "@tedix/db/queries/work-items/admissions";
import { completeLandedWork } from "@tedix/db/queries/work-items/production-verification";
import {
	completeCheckedWork,
	changePendingWorkReviewPolicy,
	decideEscalatedWorkReview,
	openHistoricalWorkCheck,
	sendBackWorkHandIn,
} from "@tedix/db/queries/work-items/hand-in";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects";
import {
	createWorkResourcePool,
	getWorkResourcePoolByKey,
	listWorkResourcePools,
	listActiveWorkResourceHolders,
	updateWorkResourcePool,
} from "@tedix/db/queries/work-items/resources";
import {
	createWorkBudgetEnvelope,
	getWorkBudgetEnvelopeByScope,
	listWorkBudgetEnvelopes,
	updateWorkBudgetEnvelope,
} from "@tedix/db/queries/work-items/budgets";
import {
	WorkBudgetEnvelopeProjectionSchema,
	WorkBudgetEnvelopeSchema,
	WorkResourcePoolProjectionSchema,
	WorkResourcePoolSchema,
} from "@tedix/api-contract/schemas/work-items";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	type BaseContext,
	createError,
	ErrorCodes,
	withAuthorization,
} from "../../orpc";
import {
	assertTediAccess,
	workObservationPrincipal,
	stampExternalAgentMetadata,
	verifiedExternalAgent,
	verifiedActiveUserMembership,
	verifiedActiveWorkActor,
} from "../work-items-principal";
import {
	assertActiveWorkItemOwner,
	assertWorkItemAccess,
	assertOwnerSetLaneExecution,
	authOs,
	requireOwnerAdminWorkItemAuthor,
	workItemAcceptanceActor,
	workItemStewardActor,
	ownAttemptCompletionProblem,
	rethrowWorkItemWriteError,
} from "./policy-helpers";
import type { OrganizationWorkStateRuntime } from "@tedix/db/queries/durable-sqlite/organization-work-state-rpc";
import { releaseWorkAdmissionHolds } from "@tedix/db/queries/work-items/resources";
import { admitWorkAttempt, previewWorkAttempt } from "./attempt-admission";
import {
	organizationAttemptPilot,
	unwrapOrganizationAttempt,
} from "../../../services/organization-interactions";
import { requireOrgId } from "../../org-scope";
import { requireFactoryAcceptance } from "../../../services/factory-cycle";
import { workTriageAuthority } from "./triage-policy";
import {
	findAssignedActiveAttempt,
	isAssignedTediExecutor,
} from "./delegated-assignment";
import {
	normalizeSubmittedEvidence,
	previewWorkEvidence,
	resolveWorkEvidenceRow,
} from "../../../services/work-evidence-resolution";
import { provisionWorkAttemptRepository } from "../../../services/work-artifacts-repository";

type WorkActor = {
	type: "user" | "tedi" | "external_agent" | "team" | "system";
	id: string;
	sessionId?: string;
};

const factoryOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Each handler enforces organization scope plus its operation-specific member, owner, or executor policy",
		},
		"mcp:messaging.write",
	),
);

/**
 * Every admission-plane rejection is a typed client error. `WorkAdmissionError`
 * is the evaluated verdict and carries its rejection code; a specification that
 * names unregistered pools is unprocessable and carries the missing keys. Any
 * other `WorkControlError` here is a CAS or eligibility conflict. Nothing from
 * this plane may fall through as a 500.
 */
function rethrowAdmissionError(error: unknown): never {
	if (error instanceof WorkAdmissionSpecificationError) {
		throw baseErrorConstructors.UNPROCESSABLE_CONTENT({
			message: error.message,
			data: { missingResourceKeys: error.missingResourceKeys },
			cause: error,
		});
	}
	if (error instanceof WorkAdmissionError) {
		throw baseErrorConstructors.CONFLICT({
			message: error.message,
			data: {
				rejectionCode: error.rejectionCode,
				reason: error.message.replace(/^NOT_ELIGIBLE: /, ""),
			},
			cause: error,
		});
	}
	if (
		error instanceof Error &&
		error.name === "WorkControlError" &&
		"code" in error &&
		typeof error.code === "string"
	) {
		if (error.code === "NOT_FOUND") {
			throw createError(ErrorCodes.NOT_FOUND, error.message);
		}
		if (error.code === "INVALID_PRINCIPAL") {
			throw createError(ErrorCodes.UNPROCESSABLE_CONTENT, error.message);
		}
		throw createError(ErrorCodes.CONFLICT, error.message);
	}
	const cause =
		error instanceof Error && "cause" in error
			? (error as Error & { cause?: unknown }).cause
			: undefined;
	if (
		(error instanceof Error && /(?:unique|constraint)/i.test(error.message)) ||
		(cause instanceof Error && /(?:unique|constraint)/i.test(cause.message))
	) {
		throw createError(ErrorCodes.CONFLICT, "The resource changed concurrently");
	}
	throw error;
}

/**
 * Attempt writes cross both planes: the admission queries throw
 * `WorkControlError`/`WorkAdmissionError`, the attempt ledger throws
 * `WorkFactoryError`. Map the admission plane first, then the ledger.
 */
function rethrowAttemptWriteError(error: unknown): never {
	if (
		error instanceof Error &&
		(error.name === "WorkControlError" ||
			error.name === "WorkAdmissionError" ||
			error.name === "WorkAdmissionSpecificationError")
	) {
		rethrowAdmissionError(error);
	}
	rethrowWorkItemWriteError(error);
}

function resourcePoolOutput(row: {
	id: string;
	orgId: string;
	resourceKey: string;
	allocationMode: "exclusive" | "capacity";
	capacity: number;
	ownerRef: string | null;
	createdAt: string;
	updatedAt: string | null;
	version: number;
}) {
	return WorkResourcePoolSchema.parse(row);
}

function budgetEnvelopeOutput(row: {
	id: string;
	orgId: string;
	scopeType: "organization" | "project" | "case" | "work_item" | "objective";
	scopeId: string;
	currency: string;
	mode: "stop" | "alert";
	alertedPercent: number;
	limitMicros: number;
	reservationMicros: number;
	enabled: boolean;
	createdAt: string;
	updatedAt: string | null;
	version: number;
}) {
	return WorkBudgetEnvelopeSchema.parse(row);
}

export const WORK_ATTEMPT_LEASE_TTL_MS = 5 * 60_000;
export async function resolveAttemptIdentity(
	context: Parameters<typeof verifiedExternalAgent>[0],
	orgId: string,
) {
	const external = await verifiedExternalAgent(context, orgId);
	if (external) return { executor: external.executor, external };
	if (!context.tediId && context.authType === "user") {
		const member = await verifiedActiveUserMembership(context, orgId);
		return {
			executor: { type: "human" as const, id: member.userId },
			external: null,
		};
	}
	if (!context.tediId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Attempt execution requires a tedi identity or verified external-agent session. This call carried neither an external-agent credential nor an owner-host Agent-Session: run `tedix agent start`, then retry with TEDIX_EXTERNAL_AGENT set to its principal key",
		);
	}
	await assertTediAccess(context, context.tediId, orgId);
	return {
		executor: { type: "tedi" as const, id: context.tediId },
		external: null,
	};
}

async function resolveActor(
	context: Parameters<typeof workObservationPrincipal>[0],
	orgId: string,
): Promise<WorkActor> {
	const principal = await workObservationPrincipal(context, orgId);
	if (principal.type === "organization") {
		return {
			type: "system",
			id: principal.id,
			sessionId: principal.sessionId,
		};
	}
	return {
		type: principal.type,
		id: principal.id,
		sessionId: principal.sessionId,
	};
}

/**
 * A project move keeps the Work's purpose truthful: objective Work takes the
 * new project's objective.
 */
async function workItemProjectMovePurpose(
	context: BaseContext,
	workItem: Awaited<ReturnType<typeof assertWorkItemAccess>>,
	projectId: string,
): Promise<{ objectiveId?: string | null }> {
	let project: { objectiveId: string | null };
	try {
		project = await assertValidWorkItemProject(context.db, {
			orgId: workItem.orgId,
			projectId,
		});
	} catch (error) {
		if (error instanceof WorkItemProjectError)
			throw createError(ErrorCodes.NOT_FOUND, "Project not found");
		throw error;
	}
	if (workItem.workClass !== "objective") return {};
	if (!project.objectiveId)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Objective Work can move only to a project with an objective",
		);
	return { objectiveId: project.objectiveId };
}

/**
 * Checks an owner's renewed task deadline and says whether the owner must
 * take over a delegated child: once its parent run has ended or its parent's
 * terms no longer cover the new deadline, no delegation can admit it again.
 */
async function renewedDeadlineAdoptsChild(
	db: Parameters<typeof taskContractRefusal>[0],
	workItem: Parameters<typeof taskContractRefusal>[1],
	deadline: string,
) {
	const now = new Date();
	const deadlineMs = Date.parse(deadline);
	if (
		deadlineMs <= now.getTime() ||
		deadlineMs > now.getTime() + WORK_ITEM_PURPOSE_EXCEPTION_MAX_MS
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"A renewed task deadline must be in the future and no more than 30 days ahead",
		);
	const terms = workItem.acceptanceContract?.taskContract;
	if (!terms || !workItem.metadata?.childDelegation) return false;
	const renewed = {
		...workItem,
		acceptanceContract: {
			...workItem.acceptanceContract!,
			taskContract: { ...terms, deadline },
		},
	};
	if (await taskContractRefusal(db, renewed, now.toISOString())) return true;
	return inheritedChildAuthority(
		db,
		renewed,
		undefined,
		now.toISOString(),
	).then(
		() => false,
		(error: unknown) => {
			if (error instanceof Error && error.name === "WorkControlError")
				return true;
			throw error;
		},
	);
}

export const updateSpecificationProcedure =
	factoryOs.updateSpecification.handler(async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		if (input.runtimeAppProof) {
			const actor = {
				type: "user" as const,
				id: await requireOwnerAdminWorkItemAuthor(
					context,
					workItem.orgId,
					"Runtime app proof configuration",
				),
			};
			if (
				input.expectedWorkItemVersion === undefined ||
				Object.keys(input).some(
					(key) =>
						!["id", "expectedWorkItemVersion", "runtimeAppProof"].includes(key),
				)
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Set the runtime app proof target separately with the exact Work version",
				);
			if (input.expectedWorkItemVersion !== workItem.version)
				throw createError(
					ErrorCodes.CONFLICT,
					"Work changed before proof configuration",
				);
			if (workItem.workKind !== "coding" || workItem.disposition !== "accepted")
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Runtime app proof requires accepted coding Work",
				);
			if (
				workItem.metadata?.artifactKind &&
				workItem.metadata.artifactKind !== "runtime_app_revision"
			)
				throw createError(
					ErrorCodes.CONFLICT,
					"Work already uses a different artifact proof type",
				);
			const { requireWorkspaceCollaboratorAccess } =
				await import("../../../services/os-workspace-collaborators");
			const { workspace } = await requireWorkspaceCollaboratorAccess(
				context,
				input.runtimeAppProof.workspaceId,
				"app.connect",
			);
			if (workspace.organizationId !== workItem.orgId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Runtime app proof must belong to the Work organization",
				);
			const { installedRuntimeAppProblem } =
				await import("./closeout-artifact");
			const problem = await installedRuntimeAppProblem(
				context,
				workItem.orgId,
				input.runtimeAppProof,
			);
			if (problem) throw createError(ErrorCodes.BAD_REQUEST, problem);
			try {
				return await updateWorkItemSpecification(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					actor,
					expectedWorkItemVersion: input.expectedWorkItemVersion,
					runtimeAppProof: input.runtimeAppProof,
				});
			} catch (error) {
				rethrowWorkItemWriteError(error);
			}
		}
		if (
			input.projectId &&
			input.executorReference &&
			input.expectedWorkItemVersion !== undefined &&
			Object.keys(input).every((key) =>
				[
					"id",
					"projectId",
					"executorReference",
					"expectedWorkItemVersion",
				].includes(key),
			)
		) {
			const triage = await workTriageAuthority(
				context,
				workItem,
				input.projectId,
			);
			if (triage) {
				const executor = input.executorReference;
				if (
					executor.type !== "external_agent" ||
					!triage.grant.executors.some((id) => id === executor.id) ||
					(workItem.executorId &&
						(workItem.executorId !== executor.id ||
							workItem.executorType !== executor.type))
				)
					throw createError(
						ErrorCodes.FORBIDDEN,
						"Triage must preserve an assigned executor and use an executor permitted by the project",
					);
				try {
					const purpose = await workItemProjectMovePurpose(
						context,
						workItem,
						input.projectId,
					);
					return await updateWorkItemSpecification(context.db, {
						orgId: workItem.orgId,
						workItemId: workItem.id,
						actor: triage.actor,
						projectId: input.projectId,
						executorReference: executor,
						...purpose,
						...(workItem.accountableOwnerId
							? {}
							: {
									accountableOwnerType: "tedi",
									accountableOwnerId: triage.actor.id,
								}),
						expectedWorkItemVersion: input.expectedWorkItemVersion,
						updatedAt: new Date().toISOString(),
					});
				} catch (error) {
					rethrowWorkItemWriteError(error);
				}
			}
		}
		if (input.idleReassignment) {
			await requireOwnerAdminWorkItemAuthor(
				context,
				workItem.orgId,
				"Idle runner reassignment",
			);
			if (
				!input.executorReference ||
				input.executorReference.type !== "external_agent" ||
				!input.expectedWorkItemVersion ||
				Object.keys(input).some(
					(key) =>
						![
							"id",
							"executorReference",
							"expectedWorkItemVersion",
							"idleReassignment",
						].includes(key),
				)
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Idle reassignment requires an executor and exact version, without specification edits",
				);
			const { idleTargetCapabilities, reassignIdleWork } =
				await import("@tedix/db/queries/work-items/idle-reassignment");
			const executor = storedExecutorName(input.executorReference.id);
			const availableCapabilities = await idleTargetCapabilities(context.db, {
				orgId: workItem.orgId,
				executor,
				required: workItem.requiredCapabilities,
			});
			const readiness = await deriveWorkItemReadiness(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				availableCapabilities,
				derivedAt: new Date().toISOString(),
			});
			if (!readiness.ready)
				throw createError(
					ErrorCodes.CONFLICT,
					`Work is not startable: ${readiness.reasons[0]?.detail ?? readiness.state}`,
				);
			const { fromExecutor, routingPick, ...reassignment } =
				input.idleReassignment;
			try {
				return await reassignIdleWork(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					expectedVersion: input.expectedWorkItemVersion,
					executor,
					availableCapabilities,
					...reassignment,
					fromExecutor: storedExecutorName(fromExecutor),
					routingPick:
						routingPick?.executor === "t3"
							? { ...routingPick, executor: LEGACY_T3_EXECUTOR }
							: routingPick,
				});
			} catch (error) {
				rethrowWorkItemWriteError(error);
			}
		}
		const { workItemSpecificationActor } =
			await import("./specification-policy");
		const actor = await workItemSpecificationActor(context, workItem, input);
		if (input.executorReference === null && actor.type !== "user")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Clearing an executor pin requires an organization owner or admin",
			);
		await assertOwnerSetLaneExecution(
			context,
			workItem.orgId,
			undefined,
			input,
		);
		if (
			input.expectedWorkItemVersion !== undefined &&
			input.expectedWorkItemVersion !== workItem.version
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Work changed before specification update",
			);
		if (workItem.handedInAt && input.reviewPolicy !== undefined) {
			if (
				Object.keys(input).some(
					(key) =>
						!["id", "expectedWorkItemVersion", "reviewPolicy"].includes(key) &&
						input[key as keyof typeof input] !== undefined,
				)
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Update a pending review policy by itself",
				);
			try {
				return await changePendingWorkReviewPolicy(
					context.db,
					workItem,
					input.reviewPolicy,
					actor,
					new Date().toISOString(),
				);
			} catch (error) {
				rethrowWorkItemWriteError(error);
			}
		}
		if (input.doneLooksLike !== undefined) {
			if (actor.type !== "user")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only an owner or admin can change the done-when",
				);
			await requireOwnerAdminWorkItemAuthor(
				context,
				workItem.orgId,
				"Changing the done-when",
			);
		}
		let adoptChildDelegation = false;
		if (input.taskContractDeadline !== undefined) {
			if (actor.type !== "user")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only an owner or admin can renew the task deadline",
				);
			await requireOwnerAdminWorkItemAuthor(
				context,
				workItem.orgId,
				"Renewing the task deadline",
			);
			adoptChildDelegation = await renewedDeadlineAdoptsChild(
				context.db,
				workItem,
				input.taskContractDeadline,
			);
		}
		if (
			actor.type !== "user" &&
			[
				actor.type === "tedi" ||
				("canAssignExecutor" in actor && actor.canAssignExecutor)
					? undefined
					: input.executorReference,
				"canMoveProject" in actor && actor.canMoveProject
					? undefined
					: input.projectId,
				input.riskLevel,
				input.workClass,
				input.purposeExceptionExpiresAt,
				input.requiredAuthorities,
				input.requiredCapabilities,
				input.accountableOwnerType,
				input.accountableOwnerId,
				input.stewardType,
				input.stewardId,
				input.delegationDepth,
				input.maxAttempts,
				input.rootWorkItemId,
				input.rootGoal,
				input.budgetShareMicros,
			].some((value) => value !== undefined)
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Risk, admission requirements and ownership remain owner/admin controlled",
			);
		}
		if (
			actor.type !== "user" &&
			input.laneDispatch &&
			(input.laneDispatch.executor !== undefined ||
				input.laneDispatch.model !== undefined)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"The model requirement remains owner/admin controlled",
			);
		if (
			input.accountableOwnerType !== undefined ||
			input.accountableOwnerId !== undefined
		) {
			await assertActiveWorkItemOwner(
				context.db,
				workItem.orgId,
				input.accountableOwnerType === undefined
					? workItem.accountableOwnerType
					: input.accountableOwnerType,
				input.accountableOwnerId === undefined
					? workItem.accountableOwnerId
					: input.accountableOwnerId,
			);
		}
		try {
			if (
				input.projectId !== undefined &&
				input.projectId !== workItem.projectId &&
				(input.workClass !== undefined ||
					input.purposeExceptionExpiresAt !== undefined)
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Move the project and repair purpose in separate updates",
				);
			let purpose: {
				objectiveId?: string | null;
				workClass?: typeof workItem.workClass;
				purposeExceptionExpiresAt?: string | null;
			} = {};
			if (
				input.workClass !== undefined ||
				input.purposeExceptionExpiresAt !== undefined
			) {
				const useProjectObjective = input.workClass === "objective";
				if (
					!useProjectObjective &&
					(workItem.objectiveId ||
						(workItem.workClass &&
							input.workClass &&
							input.workClass !== workItem.workClass) ||
						(workItem.purposeExceptionExpiresAt &&
							input.purposeExceptionExpiresAt &&
							input.purposeExceptionExpiresAt <
								workItem.purposeExceptionExpiresAt))
				) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"Purpose repair cannot replace an objective, change an existing class or shorten its window",
					);
				}
				const project = workItem.projectId
					? await assertValidWorkItemProject(context.db, {
							orgId: workItem.orgId,
							projectId: workItem.projectId,
						})
					: null;
				if (useProjectObjective && !project?.objectiveId)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						project
							? "This project's objective must be set before linking this Work item to it"
							: "This Work item must belong to a project with an objective",
					);
				if (useProjectObjective && input.purposeExceptionExpiresAt)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"An objective link cannot carry an exception expiry",
					);
				if (
					useProjectObjective &&
					workItem.objectiveId &&
					workItem.objectiveId !== project?.objectiveId
				)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"Purpose repair cannot replace an objective",
					);
				const resolved = await resolveWorkItemPurpose(context.db, {
					orgId: workItem.orgId,
					now: new Date().toISOString(),
					workClass: input.workClass ?? workItem.workClass,
					purposeExceptionExpiresAt: useProjectObjective
						? null
						: (input.purposeExceptionExpiresAt ??
							workItem.purposeExceptionExpiresAt),
					parent: workItem.parentWorkItemId
						? purposeBoundingParent(
								await assertWorkItemAccess(context, workItem.parentWorkItemId),
							)
						: null,
					project,
				});
				if (resolved.objectiveId && !useProjectObjective)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"Operational repair cannot replace inherited objective context",
					);
				purpose = resolved;
			}
			if (
				input.projectId !== undefined &&
				input.projectId !== workItem.projectId
			)
				purpose = await workItemProjectMovePurpose(
					context,
					workItem,
					input.projectId,
				);
			// Clef routes work on the any-local queue.
			const executorReference =
				input.executorReference === null
					? { type: "external_agent" as const, id: "any-local" }
					: storedWorkExecutorReference(input.executorReference);
			const laneProject =
				actor.type === "user" &&
				executorReference?.type === "external_agent" &&
				["codex", "claude-code"].includes(executorReference.id) &&
				workItem.projectId
					? await getProjectByIdForOrganization(
							context.db,
							workItem.orgId,
							workItem.projectId,
						)
					: undefined;
			const laneSteward =
				!workItem.stewardId &&
				input.stewardType === undefined &&
				input.stewardId === undefined
					? laneProject?.leadTediId
					: undefined;
			return await updateWorkItemSpecification(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				actor,
				executorReference,
				laneDispatch: input.laneDispatch,
				planning: input.planning,
				projectId: input.projectId,
				title: input.title,
				description: input.description,
				doneLooksLike: input.doneLooksLike,
				taskContractDeadline: input.taskContractDeadline,
				adoptChildDelegation,
				workKind: input.workKind,
				objectiveId: purpose.objectiveId,
				workClass: purpose.workClass ?? undefined,
				purposeExceptionExpiresAt: purpose.purposeExceptionExpiresAt,
				riskLevel: input.riskLevel,
				reviewPolicy: input.reviewPolicy,
				priority: input.priority,
				accountableOwnerType: input.accountableOwnerType,
				accountableOwnerId: input.accountableOwnerId,
				stewardType: laneSteward ? "tedi" : input.stewardType,
				stewardId: laneSteward ?? input.stewardId,
				expectedWorkItemVersion: workItem.version,
				requiredCapabilities: input.requiredCapabilities,
				requiredAuthorities: input.requiredAuthorities,
				dueDate: input.dueDate,
				deadline: input.deadline,
				startAt: input.startAt,
				durationDays: input.durationDays,
				delegationDepth: input.delegationDepth,
				maxAttempts: input.maxAttempts,
				rootWorkItemId: input.rootWorkItemId,
				rootGoal: input.rootGoal,
				budgetShareMicros: input.budgetShareMicros,
				updatedAt: new Date().toISOString(),
			});
		} catch (error) {
			if (error instanceof WorkItemPurposeError)
				throw createError(ErrorCodes.BAD_REQUEST, error.message);
			rethrowWorkItemWriteError(error);
		}
	});

export const decideEscalatedReviewProcedure = authOs.decideEscalatedReview
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only the accountable human owner can decide an escalated hand-in",
			},
			"mcp:work.write",
		),
	)
	.handler(async ({ input, context }) => {
		const item = await assertWorkItemAccess(context, input.id);
		const actor = await verifiedActiveWorkActor(context, item.orgId);
		if (
			actor.type !== "user" ||
			item.accountableOwnerType !== "user" ||
			item.accountableOwnerId !== actor.id
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the accountable owner can decide",
			);
		try {
			return await decideEscalatedWorkReview(
				context.db,
				item,
				actor.id,
				input,
				new Date().toISOString(),
			);
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	});

export const openHistoricalCheckProcedure = authOs.openHistoricalCheck
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only an organization owner or admin may request a Check of closed Work",
			},
			"mcp:work.write",
		),
	)
	.handler(async ({ input, context }) => {
		const item = await assertWorkItemAccess(context, input.id);
		const actorId = await requireOwnerAdminWorkItemAuthor(
			context,
			item.orgId,
			"Opening a Check for closed Work",
		);
		try {
			return await openHistoricalWorkCheck(
				context.db,
				item,
				actorId,
				new Date().toISOString(),
				input.reason,
			);
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	});

export const restoreFilingProcedure = factoryOs.restoreFiling.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const userId = await requireOwnerAdminWorkItemAuthor(
			context,
			workItem.orgId,
			"Restoring Work filing",
		);
		if (input.expectedWorkItemVersion !== workItem.version)
			throw createError(
				ErrorCodes.CONFLICT,
				"Work changed before filing restore",
			);
		try {
			if (input.projectId)
				await assertValidWorkItemProject(context.db, {
					orgId: workItem.orgId,
					projectId: input.projectId,
				});
			if (input.objectiveId) {
				await requireOrgObjective(context.db, {
					orgId: workItem.orgId,
					objectiveId: input.objectiveId,
				});
			}
			return await restoreWorkItemFiling(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				actor: { type: "user", id: userId },
				expectedWorkItemVersion: input.expectedWorkItemVersion,
				filing: {
					projectId: input.projectId,
					objectiveId: input.objectiveId,
					workClass: input.workClass,
					purposeExceptionExpiresAt: input.purposeExceptionExpiresAt,
				},
			});
		} catch (error) {
			if (error instanceof WorkItemProjectError)
				throw createError(ErrorCodes.NOT_FOUND, "Project not found");
			if (error instanceof WorkItemPurposeError)
				throw createError(ErrorCodes.BAD_REQUEST, error.message);
			rethrowWorkItemWriteError(error);
		}
	},
);

export const acceptProcedure = factoryOs.accept.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const actor = await workItemAcceptanceActor(
			context,
			workItem.orgId,
			workItem,
		);
		try {
			requireFactoryAcceptance(workItem.metadata, input.acceptanceContract);
			if (input.websiteAuthorization) {
				if (
					actor.type !== "user" ||
					context.ownerHostSessionId ||
					context.externalAgentSessionId ||
					context.externalAgentPrincipalId ||
					context.tediId
				)
					throw createError(
						ErrorCodes.FORBIDDEN,
						"Website authorization requires a signed-in organization owner or admin",
					);
				await requireOwnerAdminWorkItemAuthor(
					context,
					workItem.orgId,
					"Website authorization",
				);
				if (
					workItem.workKind !== "coding" ||
					workItem.disposition !== "proposed"
				)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"Website authorization must be recorded when accepting proposed coding Work",
					);
			}
			await assertActiveWorkItemOwner(
				context.db,
				workItem.orgId,
				input.approvalReviewerId ? "user" : undefined,
				input.approvalReviewerId,
			);
			return await acceptWorkItem(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				acceptanceContract: input.acceptanceContract,
				websiteAuthorization: input.websiteAuthorization
					? {
							scope: input.websiteAuthorization,
							signingSecret: context.env.SECRETS_MASTER_KEY,
						}
					: undefined,
				approvalReviewerId: input.approvalReviewerId,
				reviewPolicy: input.reviewPolicy,
				priority: input.priority,
				actor,
				expectedWorkItemVersion: workItem.version,
				applyHumanAcceptanceDefaults: true,
				keepUnfiled: input.keepUnfiled,
				applyProjectDispatchDefault: true,
				acceptedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const getReadinessProcedure = factoryOs.getReadiness.handler(
	async ({ input, context }) => {
		const now = new Date().toISOString();
		const snapshot = await readWorkItemReadiness(context.db, {
			orgId: requireOrgId(context),
			workItemId: input.id,
			derivedAt: now,
		});
		if (!snapshot) {
			// Keep the existing missing-item and cross-organization access errors.
			await assertWorkItemAccess(context, input.id);
			throw createError(ErrorCodes.NOT_FOUND, "Work Item not found");
		}
		const { workItem, readiness } = snapshot;
		const external = await verifiedExternalAgent(context, workItem.orgId);
		// Landed Work waits for its independent Check, not for another run, and
		// a held result keeps it off runner lists even where admission would pass.
		if (
			(!external && !context.tediId) ||
			readiness.state === "landed_verifying" ||
			hasLaneResultHold(readiness)
		)
			return readiness;
		if (!external)
			await assertTediAccess(context, context.tediId!, workItem.orgId);
		try {
			const preview = external
				? await previewWorkAttempt(context.db, {
						workItem,
						executor: external.executor,
						externalSessionKey: external.externalSessionKey,
						now,
					})
				: await previewWorkAttempt(context.db, {
						workItem,
						executor: { type: "tedi", id: context.tediId! },
						now,
					});
			return executorReadiness(readiness, preview.rejection);
		} catch (error) {
			rethrowAttemptWriteError(error);
		}
	},
);

function executorReadiness(
	readiness: WorkItemReadinessResult,
	rejection: Awaited<ReturnType<typeof previewWorkAttempt>>["rejection"],
): WorkItemReadinessResult {
	// Admission does not look at the start date, so a passed preview keeps it.
	const waitsForStart = readiness.gates.find(
		(gate) => gate.gate === "not_before" && gate.evaluation === "failed",
	);
	if (!rejection)
		return {
			...readiness,
			state: waitsForStart ? "not_before" : "ready",
			ready: !waitsForStart,
			reasons: waitsForStart
				? [{ code: "not_before", detail: waitsForStart.detail }]
				: [],
			gates: readiness.gates.map((gate) =>
				gate.gate === "not_before"
					? gate
					: {
							...gate,
							evaluation: "passed",
							detail:
								gate.evaluation === "passed"
									? gate.detail
									: "Verified executor admission preview passed",
						},
			),
		};
	const gateByCode: Record<
		WorkAdmissionRejectionCode,
		WorkItemReadinessGateName
	> = {
		not_accepted: "disposition",
		stale_specification: "disposition",
		purpose_blocked: "purpose",
		dependencies_blocked: "dependencies",
		capability_blocked: "capabilities",
		approval_blocked: "approvals",
		resource_blocked: "resources",
		task_contract_blocked: "task_contract",
		budget_blocked: "budget",
		already_running: "attempt",
		evaluation_required: "resources",
	};
	const state =
		readiness.state === "terminal"
			? "terminal"
			: rejection.code === "stale_specification"
				? "evaluation_required"
				: rejection.code;
	return {
		...readiness,
		state,
		ready: false,
		reasons: [{ code: state, detail: rejection.reason }],
		gates: readiness.gates.map((gate) => {
			if (gate.gate === gateByCode[rejection.code])
				return {
					...gate,
					evaluation: state === "evaluation_required" ? "unknown" : "failed",
					detail: rejection.reason,
				};
			if (
				["capabilities", "approvals", "risk", "budget", "resources"].includes(
					gate.gate,
				)
			)
				return {
					...gate,
					evaluation: "unknown",
					detail:
						"Not established by the unsuccessful executor admission preview",
				};
			return gate;
		}),
	};
}

function runnerCostForecast(metadata: Record<string, unknown> | undefined) {
	const routing = metadata?.routing;
	if (!routing || typeof routing !== "object" || !("clef" in routing)) return;
	const clef = routing.clef;
	if (!clef || typeof clef !== "object" || !("scoring" in clef)) return;
	const scoring = clef.scoring;
	if (
		!scoring ||
		typeof scoring !== "object" ||
		!("choices" in scoring) ||
		!Array.isArray(scoring.choices) ||
		!("executor" in routing)
	)
		return;
	const model = "model" in routing ? routing.model : null;
	const effort = "effort" in routing ? routing.effort : null;
	for (const entry of scoring.choices.slice(0, 64)) {
		const choice = ScoredRoutingChoiceSchema.safeParse(entry);
		if (!choice.success) continue;
		const scored = choice.data;
		if (
			scored.tool !== routing.executor ||
			(scored.model !== model &&
				!(
					typeof model === "string" && scored.model === model.split("/").at(-1)
				) &&
				!(scored.model?.split("/").at(-1) === model)) ||
			scored.effort !== effort
		)
			continue;
		if (
			scored.expectedCostUsd === null ||
			scored.expectedCostUsd > Number.MAX_SAFE_INTEGER / 100_000_000
		)
			return;
		return {
			expectedCostUsd: scored.expectedCostUsd,
			expectedCostSource:
				scored.costSource ??
				(scored.source === "similar"
					? "similar"
					: scored.source === "kind"
						? "measured"
						: "none"),
		};
	}
}

export const startAttemptProcedure = factoryOs.startAttempt.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const { executor, external } = await resolveAttemptIdentity(
			context,
			workItem.orgId,
		);
		// Human Attempts existed only for hand-cut CLI releases, which now
		// publish automatically from certified main.
		if (executor.type === "human")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Attempts need an agent or tedi executor; CLI releases publish automatically from certified main",
			);
		const startedAt = new Date().toISOString();
		if (input.metadata?.delegatedAssignedWorkItem === true) {
			// Home may already have admitted this actor without changing ownership.
			// Resume that live authority before checking permission for a new attempt.
			if (executor.type === "tedi") {
				const attempts = await listWorkItemAttempts(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					limit: 5,
				});
				const active = findAssignedActiveAttempt(
					attempts.data,
					executor.id,
					startedAt,
				);
				if (active) return { workItem, attempt: active, resumed: true };
			}
			if (
				!isAssignedTediExecutor({
					accountableOwnerType: workItem.accountableOwnerType,
					accountableOwnerId: workItem.accountableOwnerId,
					executorType: executor.type,
					executorId: executor.id,
				})
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Delegated execution is limited to Work Items assigned to this tedi",
				);
			}
		}
		try {
			const routedForecast = external
				? runnerCostForecast(input.metadata)
				: undefined;
			const measured =
				!routedForecast && external?.modelId
					? await estimateObservedWorkCost(context.db, {
							orgId: workItem.orgId,
							workKind: workItem.workKind,
							tool: external.harness,
							model: external.modelId,
							since: new Date(
								Date.parse(startedAt) - 30 * 86_400_000,
							).toISOString(),
						})
					: null;
			const forecast =
				routedForecast ??
				(measured !== null && measured <= Number.MAX_SAFE_INTEGER / 100_000_000
					? { expectedCostUsd: measured, expectedCostSource: "measured" }
					: { expectedCostUsd: null, expectedCostSource: "none" });
			const pilot = organizationAttemptPilot(context.env, workItem.orgId);
			// The pilot store decides who holds the lease before admission runs.
			const claim = pilot
				? unwrapOrganizationAttempt(
						await pilot.organizationAttemptClaim({
							orgId: workItem.orgId,
							workItemId: workItem.id,
							executorType: executor.type,
							executorId: executor.id,
							sessionId:
								executor.type === "external_agent"
									? executor.sessionId
									: undefined,
							externalSessionKey: external?.externalSessionKey,
							now: startedAt,
						}),
					)
				: undefined;
			let admission: Awaited<ReturnType<typeof admitWorkAttempt>> | undefined;
			let started: Awaited<ReturnType<typeof startWorkItemAttempt>>;
			try {
				admission =
					executor.type === "external_agent"
						? await admitWorkAttempt(context.db, {
								workItem,
								executor,
								externalSessionKey: external!.externalSessionKey,
								expectedCostUsd: forecast.expectedCostUsd,
								leaseTtlMs: WORK_ATTEMPT_LEASE_TTL_MS,
								now: startedAt,
							})
						: await admitWorkAttempt(context.db, {
								workItem,
								executor,
								leaseTtlMs: WORK_ATTEMPT_LEASE_TTL_MS,
								now: startedAt,
							});
				// Use the prepared claims: the shared reservations are inserted
				// only when the start batch commits.
				if (pilot && claim)
					unwrapOrganizationAttempt(
						await (
							pilot as unknown as OrganizationWorkStateRuntime
						).organizationResourceReserve({
							orgId: workItem.orgId,
							workItemId: workItem.id,
							fence: claim.fence,
							resources: admission.resourceClaims,
							now: startedAt,
							expiresAt: admission.expiresAt,
						}),
					);
				started = await startWorkItemAttempt(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					admissionId: admission.id,
					admission,
					executor,
					sessionId:
						executor.type === "external_agent" ? executor.sessionId : undefined,
					externalSessionKey: external?.externalSessionKey,
					runId: input.runId,
					expiresAt: admission.expiresAt,
					metadata: external
						? toJsonRecord(
								stampExternalAgentMetadata(external, {
									...input.metadata,
									...forecast,
								}),
							)
						: input.metadata
							? toJsonRecord(input.metadata)
							: undefined,
					startedAt,
				});
			} catch (error) {
				if (pilot && claim) {
					// A failure reaching the owner store must not skip shared cleanup.
					const cleanup = await Promise.allSettled([
						pilot.organizationAttemptRelease({
							orgId: workItem.orgId,
							workItemId: workItem.id,
							fence: claim.fence,
						}),
						admission &&
							releaseWorkAdmissionHolds(context.db, {
								orgId: workItem.orgId,
								admissionId: admission.id,
								now: new Date().toISOString(),
							}),
					]);
					for (const result of cleanup) {
						if (result.status === "rejected")
							console.warn("Work start cleanup failed", {
								workItemId: workItem.id,
								admissionId: admission?.id,
								error: result.reason,
							});
					}
				}
				throw error;
			}
			if (pilot && claim)
				unwrapOrganizationAttempt(
					await pilot.organizationAttemptConfirm({
						orgId: workItem.orgId,
						workItemId: workItem.id,
						fence: claim.fence,
						attemptId: started.attempt.id,
						expiresAt: started.attempt.expiresAt ?? startedAt,
					}),
				);
			if (!input.repository) return started;
			const repository = await provisionWorkAttemptRepository({
				artifacts: context.env.ARTIFACTS,
				enabled: true,
				request: input.repository,
				workItemId: workItem.id,
				workItemVersion: workItem.version,
				admissionSpecRevision: workItem.admissionSpecRevision,
				admissionId: admission.id,
				attemptId: started.attempt.id,
			});
			const attempt = await recordWorkAttemptRepository(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: started.attempt.id,
				executor,
				sessionId:
					executor.type === "external_agent" ? executor.sessionId : undefined,
				externalSessionKey: external?.externalSessionKey,
				repository,
				recordedAt: repository.observedAt,
			});
			return { ...started, attempt, repository };
		} catch (error) {
			rethrowAttemptWriteError(error);
		}
	},
);

export const replaceAdmissionSpecificationProcedure =
	factoryOs.replaceAdmissionSpecification.handler(
		async ({ input, context }) => {
			const workItem = await assertWorkItemAccess(context, input.id);
			await requireOwnerAdminWorkItemAuthor(
				context,
				workItem.orgId,
				"Work admission specification replacement",
			);
			try {
				return await replaceWorkAdmissionSpecification(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					expectedWorkItemVersion: input.expectedWorkItemVersion,
					expectedAdmissionSpecRevision: input.expectedAdmissionSpecRevision,
					specification: input.specification,
					now: new Date().toISOString(),
				});
			} catch (error) {
				rethrowAttemptWriteError(error);
			}
		},
	);

export const grantLaneAttemptProcedure = authOs
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only an owner, admin or verified designated LEAD can grant a retry",
			},
			"mcp:work.write",
		),
	)
	.grantLaneAttempt.handler(async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const external = await verifiedExternalAgent(context, workItem.orgId);
		if (
			external &&
			(workItem.disposition !== "accepted" ||
				workItem.workKind !== "coding" ||
				!(await isOrganizationOwnerLeadAgent(
					context.db,
					workItem.orgId,
					external.executor.id,
				)) ||
				ownerOnlyCompletionProblem(
					workItem,
					await getRunnerChecks(context.db, workItem.orgId),
				))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the organization's designated LEAD can grant an agent retry on accepted coding Work within the owner's delegation",
			);
		const actor = external?.executor ?? {
			type: "user" as const,
			id: await requireOwnerAdminWorkItemAuthor(
				context,
				workItem.orgId,
				"Granting a lane Attempt",
			),
		};
		if (external && input.expectedWorkItemVersion !== undefined)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an organization owner or admin can act on this hold",
			);
		try {
			return await grantLaneAttempt(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				actor,
				expectedWorkItemVersion:
					input.expectedWorkItemVersion ?? workItem.version,
				requireFailureLimit: input.expectedWorkItemVersion !== undefined,
				reason: input.reason,
				now: new Date().toISOString(),
			});
		} catch (error) {
			rethrowAttemptWriteError(error);
		}
	});

export const getAdmissionSpecificationProcedure =
	factoryOs.getAdmissionSpecification.handler(async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		return getWorkAdmissionSpecification(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
		});
	});

export const putResourcePoolProcedure = factoryOs.putResourcePool.handler(
	async ({ input, context }) => {
		const orgId = context.organizationId;
		if (!orgId)
			throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
		await requireOwnerAdminWorkItemAuthor(
			context,
			orgId,
			"Work resource pool configuration",
		);
		const now = new Date().toISOString();
		try {
			const current = await getWorkResourcePoolByKey(context.db, {
				orgId,
				resourceKey: input.resourceKey,
				includeDisabled: true,
			});
			if (current) {
				if (input.expectedVersion === undefined) {
					throw createError(
						ErrorCodes.CONFLICT,
						"expectedVersion is required to update an existing resource pool",
					);
				}
				return resourcePoolOutput(
					await updateWorkResourcePool(context.db, {
						orgId,
						poolId: current.id,
						expectedVersion: input.expectedVersion,
						allocationMode: input.allocationMode,
						capacity: input.capacity,
						ownerRef: input.ownerRef,
						now,
					}),
				);
			}
			if (input.expectedVersion !== undefined) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Cannot CAS-update a resource pool that does not exist",
				);
			}
			return resourcePoolOutput(
				await createWorkResourcePool(context.db, {
					id: crypto.randomUUID(),
					orgId,
					resourceKey: input.resourceKey,
					allocationMode: input.allocationMode,
					capacity: input.capacity,
					ownerRef: input.ownerRef,
					now,
				}),
			);
		} catch (error) {
			rethrowAdmissionError(error);
		}
	},
);

export const putBudgetEnvelopeProcedure = factoryOs.putBudgetEnvelope.handler(
	async ({ input, context }) => {
		const orgId = context.organizationId;
		if (!orgId)
			throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
		await requireOwnerAdminWorkItemAuthor(
			context,
			orgId,
			"Work budget envelope configuration",
		);
		if (input.scopeType === "objective" && input.currency !== "credits")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"An objective budget is a credit budget: set currency to credits",
			);
		const now = new Date().toISOString();
		try {
			const current = await getWorkBudgetEnvelopeByScope(context.db, {
				orgId,
				scopeType: input.scopeType,
				scopeId: input.scopeId,
				includeDisabled: true,
			});
			if (current) {
				if (input.expectedVersion === undefined) {
					throw createError(
						ErrorCodes.CONFLICT,
						"expectedVersion is required to update an existing budget envelope",
					);
				}
				if (input.currency && input.currency !== current.currency)
					throw createError(
						ErrorCodes.CONFLICT,
						"A budget envelope keeps its currency; disable it and create a new one",
					);
				return budgetEnvelopeOutput(
					await updateWorkBudgetEnvelope(context.db, {
						orgId,
						envelopeId: current.id,
						expectedVersion: input.expectedVersion,
						limitMicros: input.limitMicros,
						reservationMicros: input.reservationMicros,
						mode:
							input.scopeType === "work_item" && current.currency === "USD"
								? "alert"
								: input.mode,
						enabled: input.enabled,
						now,
					}),
				);
			}
			if (input.enabled === false)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"There is no budget to turn off at this scope",
				);
			if (input.expectedVersion !== undefined) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Cannot CAS-update a budget envelope that does not exist",
				);
			}
			return budgetEnvelopeOutput(
				await createWorkBudgetEnvelope(context.db, {
					id: crypto.randomUUID(),
					orgId,
					scopeType: input.scopeType,
					scopeId: input.scopeId,
					limitMicros: input.limitMicros,
					reservationMicros:
						input.currency === "credits" ? 0 : input.reservationMicros,
					currency: input.currency ?? "USD",
					mode:
						input.scopeType === "work_item" && input.currency !== "credits"
							? "alert"
							: input.mode,
					now,
				}),
			);
		} catch (error) {
			rethrowAdmissionError(error);
		}
	},
);

export const listResourcePoolsProcedure = factoryOs.listResourcePools.handler(
	async ({ input, context }) => {
		const orgId = context.organizationId;
		if (!orgId)
			throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
		const observedAt = new Date().toISOString();
		const limit = input?.limit ?? 50;
		const page = await listWorkResourcePools(context.db, {
			orgId,
			at: observedAt,
			resourceKey: input?.resourceKey,
			saturatedOnly: input?.saturatedOnly,
			cursor: input?.cursor,
			limit,
		});
		const holders = await listActiveWorkResourceHolders(context.db, {
			orgId,
			poolIds: page.data.map((row) => row.pool.id),
			at: observedAt,
		});
		return {
			data: page.data.map((row) =>
				WorkResourcePoolProjectionSchema.parse({
					pool: resourcePoolOutput(row.pool),
					activeReserved: row.activeReserved,
					effectiveAvailable: row.effectiveAvailable,
					holders: holders
						.filter((holder) => holder.poolId === row.pool.id)
						.slice(0, 8)
						.map(
							({
								poolId: _poolId,
								reservationId: _reservationId,
								holderRank: _rank,
								...holder
							}) => holder,
						),
					holdersTruncated:
						holders.filter((holder) => holder.poolId === row.pool.id).length >
						8,
				}),
			),
			nextCursor: page.nextCursor,
			observedAt,
		};
	},
);

export const listBudgetEnvelopesProcedure =
	factoryOs.listBudgetEnvelopes.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		if (!orgId)
			throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
		const observedAt = new Date().toISOString();
		const limit = input?.limit ?? 50;
		const page = await listWorkBudgetEnvelopes(context.db, {
			orgId,
			at: observedAt,
			cursor: input?.cursor,
			limit,
			includeDisabled: input?.includeDisabled,
		});
		// A credit budget's spend lives in the organization wallet.
		const creditIds = page.data
			.filter((row) => row.currency === CREDIT_BUDGET_CURRENCY)
			.map((row) => row.id);
		const walletSpend = creditIds.length
			? ((await walletRpc(context.env).wallet(orgId, "budget-spend", {
					budgetIds: creditIds,
				})) as Record<string, number>)
			: {};
		return {
			data: page.data.map((row) => {
				const committedMicros =
					row.currency === CREDIT_BUDGET_CURRENCY
						? (walletSpend[row.id] ?? 0)
						: row.committedMicros;
				const expectedMicros =
					row.reservationMicros > 0 ? row.reservationMicros : null;
				const actualMicros = row.actualCostMicros;
				return WorkBudgetEnvelopeProjectionSchema.parse({
					envelope: budgetEnvelopeOutput(row),
					...(row.scopeType === "work_item" &&
					row.mode === "alert" &&
					row.currency === "USD"
						? {
								workCost: {
									expectedMicros,
									actualMicros,
									variance:
										expectedMicros !== null && actualMicros !== null
											? actualMicros / expectedMicros
											: null,
								},
							}
						: {}),
					committedMicros,
					availableMicros: Math.max(0, row.limitMicros - committedMicros),
				});
			}),
			nextCursor: page.nextCursor,
			observedAt,
		};
	});

export const heartbeatAttemptProcedure = factoryOs.heartbeatAttempt.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const { executor, external } = await resolveAttemptIdentity(
			context,
			workItem.orgId,
		);
		try {
			const heartbeat = {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				executor,
				sessionId:
					executor.type === "external_agent" ? executor.sessionId : undefined,
				externalSessionKey: external?.externalSessionKey,
				heartbeatAt: new Date().toISOString(),
				leaseTtlMs: WORK_ATTEMPT_LEASE_TTL_MS,
				costMicros: input.costMicros,
				runnerSample: input.runnerSample,
			};
			const pilot = organizationAttemptPilot(context.env, workItem.orgId);
			return pilot
				? unwrapOrganizationAttempt(
						await pilot.organizationAttemptHeartbeat(heartbeat),
					)
				: await heartbeatWorkItemAttempt(context.db, heartbeat);
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const settleAttemptProcedure = factoryOs.settleAttempt.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const { executor, external } = await resolveAttemptIdentity(
			context,
			workItem.orgId,
		);
		try {
			const { complete, settlement } = input;
			if (input.metadata && "runQuestion" in input.metadata)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Create a canonical Work Interaction before returning waiting_on_user",
				);
			if (input.metadata && "settlement" in input.metadata)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Put result proof in the typed settlement field.",
				);
			if (complete && input.outcome !== "succeeded")
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Closeout requires outcome succeeded.",
				);
			if (complete && workItem.disposition === "completed") {
				const prior = await getRecordedWorkItemAttempt(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					attemptId: input.attemptId,
				});
				if (
					prior?.outcome === "succeeded" &&
					prior.executorType === executor.type &&
					prior.executorId === executor.id &&
					prior.executorSessionId === (external?.executor.sessionId ?? null) &&
					prior.externalSessionKey === (external?.externalSessionKey ?? null) &&
					prior.metadata.closedWorkVersion ===
						complete.expectedWorkItemVersion &&
					workItem.version === complete.expectedWorkItemVersion + 1 &&
					prior.finishedAt === workItem.completedAt
				)
					return {
						workItem,
						attempt: prior,
						settlement: WorkAttemptSettlementSchema.safeParse(
							prior.metadata.settlement,
						).data,
					};
			}
			// An exact retry of a settled Attempt gets the stored receipt before
			// any check that needs the Attempt to still be active.
			const earlyPilot = organizationAttemptPilot(context.env, workItem.orgId);
			if (earlyPilot) {
				const { receipt } = unwrapOrganizationAttempt(
					await earlyPilot.organizationAttemptReplay({
						orgId: workItem.orgId,
						workItemId: workItem.id,
						attemptId: input.attemptId,
						executor,
						sessionId:
							executor.type === "external_agent"
								? executor.sessionId
								: undefined,
						externalSessionKey: external?.externalSessionKey,
						outcome: input.outcome,
					}),
				);
				if (receipt)
					return {
						workItem: receipt.workItem,
						attempt: receipt.attempt,
						settlement,
					};
			}
			const attempt = await getAuthoritativeWorkItemAttempt(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				executor,
				sessionId:
					executor.type === "external_agent" ? executor.sessionId : undefined,
				externalSessionKey: external?.externalSessionKey,
			});
			const receiptMetadata = {
				...input.metadata,
				...(settlement ? { settlement } : {}),
			};
			const mergedMetadata = {
				...attempt.metadata,
				...toJsonRecord(receiptMetadata),
			};
			if (
				input.outcome === "succeeded" &&
				!(await hasRecoveredCommitCustody(context, attempt, mergedMetadata))
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Recovered commits require custody from an admitted Attempt of this Work and its recorded session",
				);
			}
			let completion:
				| { actor: WorkActor; expectedWorkItemVersion: number }
				| undefined;
			if (complete) {
				if (
					workItem.disposition !== "accepted" ||
					workItem.version !== complete.expectedWorkItemVersion
				)
					throw createError(
						ErrorCodes.CONFLICT,
						"Work changed before closeout. Read its current revision before retrying.",
					);
				if (external) {
					const problem = await ownAttemptCompletionProblem(context, workItem, {
						...attempt,
						metadata: mergedMetadata,
					});
					if (problem) throw createError(ErrorCodes.FORBIDDEN, problem);
					completion = {
						actor: {
							type: "external_agent",
							id: executor.id,
							sessionId: external.executor.sessionId,
						},
						expectedWorkItemVersion: complete.expectedWorkItemVersion,
					};
				} else {
					completion = {
						actor: await workItemStewardActor(context, workItem, "completion"),
						expectedWorkItemVersion: complete.expectedWorkItemVersion,
					};
				}
			}
			const { summarizeFeedOutcome } =
				await import("../../../services/feed-outcome-summary");
			const feedSentence = await summarizeFeedOutcome(context, {
				organizationId: workItem.orgId,
				title: workItem.title,
				outcome: input.outcome,
				summary: input.summary,
			});
			const { attemptRunnerMetrics } =
				await import("../../../services/attempt-runner-metrics");
			const runnerMetrics = await attemptRunnerMetrics(
				context,
				external,
				mergedMetadata,
				workItem.orgId,
			);
			const metadata = {
				...receiptMetadata,
				feedSentence,
				runnerMetrics,
			};
			const estimatedUsd = runnerMetrics.estimatedCostUsd;
			const runnerCostMicros = mergedMetadata.runnerCostMicros;
			const resolvedCostMicros =
				input.costMicros ??
				(typeof estimatedUsd === "number" &&
				Number.isFinite(estimatedUsd) &&
				estimatedUsd >= 0
					? Math.round(estimatedUsd * 1_000_000)
					: typeof runnerCostMicros === "number" &&
						  Number.isFinite(runnerCostMicros) &&
						  runnerCostMicros >= 0
						? Math.round(runnerCostMicros)
						: undefined);
			const settledAt = new Date().toISOString();
			const attemptSettlement = {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				executor,
				sessionId:
					executor.type === "external_agent" ? executor.sessionId : undefined,
				externalSessionKey: external?.externalSessionKey,
				outcome: input.outcome,
				reviewPolicy: input.reviewPolicy,
				summary: input.summary,
				metadata: external
					? toJsonRecord(stampExternalAgentMetadata(external, metadata))
					: toJsonRecord(metadata),
				repositoryLifecycle: input.repositoryLifecycle,
				completion,
				costMicros: resolvedCostMicros,
				settledAt,
			};
			const pilot = organizationAttemptPilot(context.env, workItem.orgId);
			const pilotSettled = pilot
				? unwrapOrganizationAttempt(
						await pilot.organizationAttemptSettle(attemptSettlement),
					)
				: undefined;
			// An exact retry gets the stored receipt; nothing else runs again.
			if (pilotSettled?.replayed)
				return {
					workItem: pilotSettled.workItem,
					attempt: pilotSettled.attempt,
					settlement,
				};
			const settled =
				pilotSettled ??
				(await settleWorkItemAttempt(context.db, attemptSettlement));
			if (
				isRecord(mergedMetadata.routing) &&
				typeof mergedMetadata.routing.modelProvider === "string" &&
				mergedMetadata.routing.modelProvider.startsWith("key/")
			) {
				const { recordOwnKeyAttemptUsage } =
					await import("../../../services/own-key-attempt-usage");
				// The settle is recorded; a ledger write failure must not undo it.
				await recordOwnKeyAttemptUsage(context, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					attemptId: input.attemptId,
					metadata: mergedMetadata,
					runnerMetrics,
					settledAt,
				}).catch((error: unknown) =>
					console.warn("own-key Attempt ledger row failed", {
						workItemId: workItem.id,
						exception: safeExceptionTopology(error),
					}),
				);
			}
			const block = settled.workItem.metadata?.runBlock;
			if (
				context.waitUntil &&
				isRecord(block) &&
				block.kind === "person" &&
				block.version === settled.workItem.version &&
				block.settledAt === settledAt &&
				block.interactionId === null
			) {
				context.waitUntil(
					import("../agent-turn-triage")
						.then(({ triageHeldWorkQuestions }) =>
							triageHeldWorkQuestions(context, {
								orgId: workItem.orgId,
								at: settledAt,
								deadlineMs: Date.now() + 10_000,
								workItemId: workItem.id,
							}),
						)
						.catch((error: unknown) =>
							console.warn("held Work question triage failed", {
								workItemId: workItem.id,
								exception: safeExceptionTopology(error),
							}),
						),
				);
			}
			const { notifyAgentRunEnded } =
				await import("../../../services/agent-run-ended-notice");
			// The settle is recorded; reporting it to the chat must not delay or
			// fail the runner's response.
			const notice = notifyAgentRunEnded(
				context,
				settled.workItem,
				settled.attempt,
			);
			if (context.waitUntil) context.waitUntil(notice);
			else await notice;
			const { recordAgentRunOutcomeLesson } =
				await import("../../../services/agent-run-outcome-lesson");
			// The tedi that started the run remembers how it ended.
			const lesson = recordAgentRunOutcomeLesson(
				context,
				settled.workItem,
				settled.attempt,
			);
			if (context.waitUntil) context.waitUntil(lesson);
			else await lesson;
			if (settled.workItem.disposition === "completed")
				await recordWorkCompletedLearning(context, settled.workItem);
			return { ...settled, settlement };
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const listAttemptsProcedure = factoryOs.listAttempts.handler(
	async ({ input, context }) => {
		const request =
			input.nativeStewardCloseout !== undefined
				? normalizeNativeStewardCloseoutInput({
						nativeStewardCloseout: input.nativeStewardCloseout,
					})
				: { id: input.id, nativeStewardCloseout: undefined };
		if (request.nativeStewardCloseout)
			await assertNativeStewardCloseout(context, {
				id: request.id,
				nativeStewardCloseout: request.nativeStewardCloseout,
			});
		const workItem = await assertWorkItemAccess(context, request.id);
		const cursor = "cursor" in input ? input.cursor : undefined;
		const resolver = createCommitResolver(context.db);
		return listWorkItemAttempts(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			cursor: cursor ? { startedAt: cursor.at, id: cursor.id } : undefined,
			limit: "limit" in input ? input.limit : 1,
		}).then(async (page) => ({
			data: await Promise.all(
				page.data.map(async (row) => ({
					...row,
					metadata: await canonicalSettlementMetadata(resolver, row.metadata),
				})),
			),
			nextCursor: page.nextCursor
				? { at: page.nextCursor.startedAt, id: page.nextCursor.id }
				: null,
		}));
	},
);

export const submitEvidenceProcedure = factoryOs.submitEvidence.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const actor = await resolveActor(context, workItem.orgId);
		const external =
			actor.type === "external_agent"
				? await verifiedExternalAgent(context, workItem.orgId)
				: null;
		try {
			const normalized = await normalizeSubmittedEvidence(context, {
				uri: input.uri,
				metadata: input.metadata ? toJsonRecord(input.metadata) : undefined,
			});
			const evidence = await submitWorkItemEvidence(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				externalSessionKey: external?.externalSessionKey,
				claimKey: input.claimKey,
				kind: input.kind,
				uri: normalized.uri,
				digest: normalized.digest,
				mediaType: normalized.mediaType,
				label: input.label,
				metadata: normalized.metadata,
				submittedBy: actor,
				submittedAt: new Date().toISOString(),
			});
			// Evidence is recorded telemetry, not a gate: nothing is woken, no
			// readback is performed, and no disposition is required
			// (decisions/minimal-gates-over-pre-proof.md).
			return resolveWorkEvidenceRow(context, evidence);
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const listEvidenceProcedure = factoryOs.listEvidence.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		return listWorkItemEvidence(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			cursor: input.cursor
				? { submittedAt: input.cursor.at, id: input.cursor.id }
				: undefined,
			limit: input.limit,
		}).then(async (page) => ({
			data: await Promise.all(
				page.data.map((row) => resolveWorkEvidenceRow(context, row)),
			),
			nextCursor: page.nextCursor
				? { at: page.nextCursor.submittedAt, id: page.nextCursor.id }
				: null,
		}));
	},
);

export const previewEvidenceProcedure = factoryOs.previewEvidence.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const evidence = await getWorkItemEvidence(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			evidenceId: input.evidenceId,
		});
		if (!evidence)
			throw createError(ErrorCodes.NOT_FOUND, "Work evidence not found");
		return previewWorkEvidence(context, evidence);
	},
);

export const listEventsProcedure = factoryOs.listEvents.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const events = await listWorkItemEvents(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			afterSequence: input.afterSequence,
			limit: input.limit,
		});
		return {
			events,
			nextSequence:
				events.length === input.limit
					? events[events.length - 1]!.sequence
					: null,
		};
	},
);

async function recordWorkCompletedLearning(
	context: BaseContext,
	completed: Awaited<ReturnType<typeof assertWorkItemAccess>>,
) {
	await recordObservedLearningInteraction(context, {
		organizationId: completed.orgId,
		clientEventId: `work-outcome:${completed.id}:completed`,
		eventKind: "accepted",
		surface: "work_outcome",
		targetType: "work_item",
		targetId: completed.id,
		metadata: {
			decisionClass: completed.workKind,
			projectId: completed.projectId,
			outcome:
				!completed.deadline || !completed.completedAt
					? "completed"
					: Date.parse(completed.completedAt) <=
						  Date.parse(
								completed.deadline.length === 10
									? `${completed.deadline}T23:59:59.999Z`
									: completed.deadline,
						  )
						? "completed_on_time"
						: "completed_late",
			deadline: completed.deadline,
			completedAt: completed.completedAt,
		},
	});
}

export const completeProcedure = factoryOs.complete.handler(
	async ({ input, context }) => {
		const expectedHandInVersion =
			"expectedHandInVersion" in input
				? input.expectedHandInVersion
				: undefined;
		if (expectedHandInVersion !== undefined) {
			const item = await assertWorkItemAccess(context, input.id);
			const reviewerId = await requireHandInReviewer(context, item);
			try {
				const completed = await completeWorkItem(context.db, {
					orgId: item.orgId,
					workItemId: item.id,
					actor: { type: "user", id: reviewerId },
					expectedWorkItemVersion: expectedHandInVersion,
					requirePendingHandIn: true,
				});
				await recordWorkCompletedLearning(context, completed);
				return completed;
			} catch (error) {
				rethrowWorkItemWriteError(error);
			}
		}
		if ("note" in input && input.note !== undefined) {
			const item = await assertWorkItemAccess(context, input.id);
			const actor = await verifiedActiveWorkActor(context, item.orgId);
			if (actor.type !== "user")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only an organization owner or admin can complete checked Work with a note",
				);
			const actorId = await requireOwnerAdminWorkItemAuthor(
				context,
				item.orgId,
				"Completion of checked Work",
			);
			try {
				const now = new Date().toISOString();
				const completed = await completeCheckedWork(
					context.db,
					item,
					actorId,
					input.note,
					now,
				);
				// A closed Fix also closes its landed low or medium risk original.
				if (
					completed.metadata?.reviewStep === "fix" &&
					completed.reviewOfWorkItemId
				)
					await completeLandedWork(context.db, {
						orgId: completed.orgId,
						now,
						workItemId: completed.reviewOfWorkItemId,
					}).catch((error: unknown) =>
						console.warn("[work-complete] original closeout failed", {
							workItemId: completed.reviewOfWorkItemId,
							error: error instanceof Error ? error.message : String(error),
						}),
					);
				await recordWorkCompletedLearning(context, completed);
				return completed;
			} catch (error) {
				rethrowWorkItemWriteError(error);
			}
		}
		const request =
			input.nativeStewardCloseout !== undefined
				? normalizeNativeStewardCloseoutInput({
						nativeStewardCloseout: input.nativeStewardCloseout,
					})
				: { id: input.id, nativeStewardCloseout: undefined };
		const native = request.nativeStewardCloseout
			? await prepareNativeStewardCloseout(context, {
					id: request.id,
					nativeStewardCloseout: request.nativeStewardCloseout,
				})
			: null;
		const workItem =
			native?.item ?? (await assertWorkItemAccess(context, request.id));
		if (native?.completed) return workItem;
		const implementation = native
			? null
			: await verifiedImplementationCloseout(context, workItem);
		const actor =
			implementation?.actor ??
			(await workItemStewardActor(context, workItem, "completion"));
		try {
			const completed = await completeWorkItem(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				actor,
				expectedWorkItemVersion:
					request.nativeStewardCloseout?.expectedWorkItemVersion ??
					workItem.version,
				nativeStewardCloseout: native?.fence ?? undefined,
				reclassifiedImplementationAttemptId: implementation?.attemptId,
				closingComment: implementation
					? {
							id: crypto.randomUUID(),
							body: `Classified as coding and completed after verifying commit ${implementation.commit} on main.`,
							metadata: {
								observationId: implementation.observationId,
								attemptId: implementation.attemptId,
								previousKind: "design",
							},
						}
					: (native?.closingComment ?? undefined),
				completedAt: new Date().toISOString(),
			});
			await recordWorkCompletedLearning(context, completed);
			return completed;
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

async function requireHandInReviewer(
	context: BaseContext,
	item: Awaited<ReturnType<typeof assertWorkItemAccess>>,
) {
	if (context.ownerHostSessionId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the assigned reviewer can decide this hand-in",
		);
	const actor = await verifiedActiveWorkActor(context, item.orgId);
	if (
		actor.type !== "user" ||
		item.reviewerType !== "user" ||
		item.reviewerId !== actor.id
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the assigned reviewer can decide this hand-in",
		);
	return actor.id;
}

export const sendBackHandInProcedure = factoryOs.sendBackHandIn.handler(
	async ({ input, context }) => {
		const item = await assertWorkItemAccess(context, input.id);
		const reviewerId = await requireHandInReviewer(context, item);
		try {
			return await sendBackWorkHandIn(context.db, item, {
				reviewerId,
				expectedVersion: input.expectedHandInVersion,
				reason: input.reason,
			});
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const cancelFactoryWorkItemProcedure = factoryOs.cancel.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const actor = await workItemStewardActor(
			context,
			workItem,
			"cancellation",
			input.reason,
		);
		try {
			return await cancelWorkItem(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				actor,
				reason: input.reason,
				expectedWorkItemVersion:
					input.hygiene?.expectedWorkItemVersion ?? workItem.version,
				hygiene: input.hygiene,
				cancelledAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

const cliLedgerOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Each ledger verifies Work Item organization access before reading scoped rows",
		},
		"mcp:work.read",
	),
);
export const listAttemptCliProjectionProcedure =
	cliLedgerOs.listAttemptCliProjection.handler(async ({ input, context }) => {
		const resolver = createCommitResolver(context.db);
		if (input.workItemIds) {
			if (input.id || input.cursor || (input.limit ?? 2) > 2)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Batch Attempt reads accept only Work Item IDs and a limit of at most 2 per item",
				);
			const pages = await listWorkItemAttemptPages(
				context.db,
				requireOrgId(context),
				input.workItemIds,
				input.limit ?? 2,
			);
			return {
				data: [],
				nextCursor: null,
				pages: await Promise.all(
					pages.map(async (page) => ({
						...page,
						data: await Promise.all(
							page.data.map(async (row) => ({
								...row,
								metadata: await canonicalSettlementMetadata(
									resolver,
									row.metadata,
								),
							})),
						),
						nextCursor: page.nextCursor
							? { at: page.nextCursor.startedAt, id: page.nextCursor.id }
							: null,
					})),
				),
			};
		}
		if (!input.id)
			throw createError(ErrorCodes.BAD_REQUEST, "A Work Item ID is required");
		const w = await assertWorkItemAccess(context, input.id);
		const p = await listWorkItemAttempts(context.db, {
			orgId: w.orgId,
			workItemId: w.id,
			cursor: input.cursor
				? { startedAt: input.cursor.at, id: input.cursor.id }
				: undefined,
			limit: input.limit,
		});
		return ListWorkAttemptCliProjectionResultSchema.parse({
			data: await Promise.all(
				p.data.map(async (row) =>
					WorkAttemptCliRowSchema.strip().parse({
						...row,
						runnerMetrics: row.metadata.runnerMetrics,
						metadata: await canonicalSettlementMetadata(resolver, row.metadata),
					}),
				),
			),
			nextCursor: p.nextCursor
				? { at: p.nextCursor.startedAt, id: p.nextCursor.id }
				: null,
		});
	});
export const listEvidenceCliProjectionProcedure =
	cliLedgerOs.listEvidenceCliProjection.handler(async ({ input, context }) => {
		const w = await assertWorkItemAccess(context, input.id);
		const p = await listWorkItemEvidence(context.db, {
			orgId: w.orgId,
			workItemId: w.id,
			cursor: input.cursor
				? { submittedAt: input.cursor.at, id: input.cursor.id }
				: undefined,
			limit: input.limit,
		});
		const rows = await Promise.all(
			p.data.map((row) => resolveWorkEvidenceRow(context, row)),
		);
		return ListWorkEvidenceCliProjectionResultSchema.parse({
			data: rows.map((row) => WorkEvidenceCliRowSchema.strip().parse(row)),
			nextCursor: p.nextCursor
				? { at: p.nextCursor.submittedAt, id: p.nextCursor.id }
				: null,
		});
	});
export const listEventCliProjectionProcedure =
	cliLedgerOs.listEventCliProjection.handler(async ({ input, context }) => {
		const w = await assertWorkItemAccess(context, input.id);
		const rows = await listWorkItemEvents(context.db, {
			orgId: w.orgId,
			workItemId: w.id,
			afterSequence: input.afterSequence,
			limit: input.limit,
		});
		return ListWorkEventCliProjectionResultSchema.parse({
			events: rows.map((row) => WorkEventCliRowSchema.strip().parse(row)),
			nextSequence: rows.length === input.limit ? rows.at(-1)!.sequence : null,
		});
	});
