import {
	assertValidWorkItemProject,
	purposeBoundingParent,
	resolveWorkItemPurpose,
} from "@tedix/db/queries/work-items/purpose";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { deriveWorkItemReadiness } from "@tedix/db/queries/work-items/readiness";
import { changePendingWorkReviewPolicy } from "@tedix/db/queries/work-items/work-review-policy";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import { createError, ErrorCodes } from "../../orpc";
import {
	assertActiveWorkItemOwner,
	assertWorkItemAccess,
	requireOwnerAdminWorkItemAuthor,
} from "./access-guards";
import { assertOwnerSetLaneExecution } from "./owner-lane-policy";
import {
	rethrowWorkItemPurposeError,
	rethrowWorkItemWriteError,
} from "./work-item-errors";
import { factoryOs } from "./work-authorization";
import { workTriageAuthority } from "./triage-policy";
import {
	renewedDeadlineAdoptsChild,
	throwWorkItemVersionConflict,
	throwWorkItemVersionConflictIfChanged,
	workItemProjectMovePurpose,
} from "./work-item-version-conflicts";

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
				{ projectOwnerCustody: true },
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
					"With idleReassignment, send only id (full UUID), idleReassignment (object), expectedWorkItemVersion (current positive integer), and executorReference ({ type: 'external_agent', id: '<local executor>' }). Send specification edits separately.",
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
			rethrowWorkItemPurposeError(error);
			await throwWorkItemVersionConflictIfChanged(
				context,
				workItem,
				input.expectedWorkItemVersion ?? workItem.version,
				error,
			);
			rethrowWorkItemWriteError(error);
		}
	});
