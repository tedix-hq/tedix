import { verifiedImplementationCloseout } from "./implementation-closeout";
import {
	normalizeNativeStewardCloseoutInput,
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
	acceptWorkItem,
	cancelWorkItem,
	completeWorkItem,
} from "@tedix/db/queries/work-items/crud";
import {
	restoreWorkItemFiling,
	updateWorkItemSpecification,
} from "@tedix/db/queries/work-items/work-item-specification";
import { deriveWorkItemReadiness } from "@tedix/db/queries/work-items/readiness";
import {
	getWorkAdmissionSpecification,
	replaceWorkAdmissionSpecification,
} from "@tedix/db/queries/work-items/admission-specifications";
import { completeLandedWork } from "@tedix/db/queries/work-items/production-verification";
import {
	decideEscalatedWorkReview,
	openHistoricalWorkCheck,
	sendBackWorkHandIn,
} from "@tedix/db/queries/work-items/hand-in";
import { changePendingWorkReviewPolicy } from "@tedix/db/queries/work-items/work-review-policy";
import { completeCheckedWork } from "@tedix/db/queries/work-items/landed-work-close";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects";
import { listWorkItemVersionChanges } from "@tedix/db/queries/work-items/events";
import {
	type BaseContext,
	createError,
	createErrorWithData,
	ErrorCodes,
} from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { verifiedActiveWorkActor } from "../work-items-principal";
import {
	assertActiveWorkItemOwner,
	assertWorkItemAccess,
	assertOwnerSetLaneExecution,
	authOs,
	requireOwnerAdminWorkItemAuthor,
	workItemAcceptanceActor,
	workItemStewardActor,
	rethrowWorkItemWriteError,
	factoryOs,
	rethrowAttemptWriteError,
} from "./policy-helpers";
import { requireFactoryAcceptance } from "../../../services/factory-cycle";
import { workTriageAuthority } from "./triage-policy";
import { assertWorkResourceReadGrants } from "./resource-read-grants";

async function throwWorkItemVersionConflict(
	context: BaseContext,
	workItem: { id: string; orgId: string; version: number },
	expectedWorkItemVersion: number,
): Promise<never> {
	const { changes, truncated } = await listWorkItemVersionChanges(context.db, {
		orgId: workItem.orgId,
		workItemId: workItem.id,
		afterVersion: expectedWorkItemVersion,
		throughVersion: workItem.version,
	});
	throw createErrorWithData(ErrorCodes.CONFLICT, "Work changed before update", {
		expectedWorkItemVersion,
		currentWorkItemVersion: workItem.version,
		changes: changes.map((change) => ({
			workItemVersion: change.workItemVersion,
			eventType: change.eventType,
			changedFields: Array.isArray(change.changedFields)
				? change.changedFields
						.filter((field): field is string => typeof field === "string")
						.slice(0, 100)
				: [],
			occurredAt: change.occurredAt,
		})),
		changesTruncated: truncated,
	});
}

async function throwWorkItemVersionConflictIfChanged(
	context: BaseContext,
	workItem: { id: string; orgId: string; version: number },
	expectedWorkItemVersion: number,
	error: unknown,
): Promise<void> {
	if (!(error instanceof Error) || !("code" in error)) return;
	const conflict = error.code === "CONFLICT";
	const staleWrite =
		error.name === "WorkFactoryError" && error.code === "NOT_READY";
	if (!conflict && !staleWrite) return;
	const current = await assertWorkItemAccess(context, workItem.id);
	if (current.version !== workItem.version)
		await throwWorkItemVersionConflict(
			context,
			current,
			expectedWorkItemVersion,
		);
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
				await throwWorkItemVersionConflict(
					context,
					workItem,
					input.expectedWorkItemVersion,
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
				await import("../../../services/workspace-collaborator-access");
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
				await throwWorkItemVersionConflictIfChanged(
					context,
					workItem,
					input.expectedWorkItemVersion,
					error,
				);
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
					await throwWorkItemVersionConflictIfChanged(
						context,
						workItem,
						input.expectedWorkItemVersion,
						error,
					);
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
			if (input.expectedWorkItemVersion !== workItem.version)
				await throwWorkItemVersionConflict(
					context,
					workItem,
					input.expectedWorkItemVersion,
				);
			const { idleTargetCapabilities, reassignIdleWork } =
				await import("@tedix/db/queries/work-items/idle-reassignment");
			const executor = input.executorReference.id;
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
					fromExecutor,
					routingPick,
				});
			} catch (error) {
				await throwWorkItemVersionConflictIfChanged(
					context,
					workItem,
					input.expectedWorkItemVersion,
					error,
				);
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
			await throwWorkItemVersionConflict(
				context,
				workItem,
				input.expectedWorkItemVersion,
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
				await throwWorkItemVersionConflictIfChanged(
					context,
					workItem,
					input.expectedWorkItemVersion ?? workItem.version,
					error,
				);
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
					: input.executorReference;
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
			await throwWorkItemVersionConflictIfChanged(
				context,
				workItem,
				input.expectedWorkItemVersion ?? workItem.version,
				error,
			);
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

export const replaceAdmissionSpecificationProcedure =
	factoryOs.replaceAdmissionSpecification.handler(
		async ({ input, context }) => {
			const workItem = await assertWorkItemAccess(context, input.id);
			await requireOwnerAdminWorkItemAuthor(
				context,
				workItem.orgId,
				"Work admission specification replacement",
			);
			const grants = input.specification.readGrants;
			if (grants !== undefined) {
				if (
					context.externalAgentPrincipalId ||
					context.ownerHostSessionId ||
					context.browserAgentSeat
				)
					throw createError(
						ErrorCodes.FORBIDDEN,
						"Changing Work resource read grants requires a human owner or admin",
					);
				if (grants.length && workItem.disposition !== "accepted")
					throw createError(
						ErrorCodes.CONFLICT,
						"Accept the Work before granting resource access",
					);
				await assertWorkResourceReadGrants(context, workItem.orgId, grants);
			}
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

export const getAdmissionSpecificationProcedure =
	factoryOs.getAdmissionSpecification.handler(async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		return getWorkAdmissionSpecification(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
		});
	});

export async function recordWorkCompletedLearning(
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
