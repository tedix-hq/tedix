import { humanHandInAssignee } from "@tedix/api-contract/schemas/work-item-detail";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import { tediRepeat } from "@tedix/api-contract/utils/task-repeat";
import { hasLiveRun } from "@tedix/db/queries/work-items/repeating-tasks";
import { cancelWorkItem } from "@tedix/db/queries/work-items/work-item-cancel";
import { taskGiver } from "@tedix/db/queries/work-items/specification-access";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { changePendingWorkReviewPolicy } from "@tedix/db/queries/work-items/work-review-policy";
import { createError, ErrorCodes } from "../../orpc";
import { assertWorkItemAccess } from "./access-guards";
import { assertOwnerSetLaneExecution } from "./owner-lane-policy";
import { isReopenedHold } from "@tedix/api-contract/schemas/work-execution";
import { personStartsTedi, startAssignedTedi } from "./proposal-start-helpers";
import { validateSpecificationGovernance } from "./specification-governance";
import { resolveSpecificationPurposeUpdate } from "./specification-purpose-update";
import {
	trySpecificationTriage,
	updateIdleReassignment,
} from "./specification-routing-updates";
import { updateRuntimeAppProof } from "./specification-runtime-app-proof";
import { requireRepeatableTask, tediRepeatDates } from "./repeating-task";
import { requireTaskWorkspace } from "./task-workspace";
import { factoryOs } from "./work-authorization";
import {
	rethrowWorkItemPurposeError,
	rethrowWorkItemWriteError,
} from "./work-item-errors";
import {
	throwWorkItemVersionConflict,
	throwWorkItemVersionConflictIfChanged,
} from "./work-item-version-conflicts";

export const updateSpecificationProcedure =
	factoryOs.updateSpecification.handler(async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		if (input.runtimeAppProof)
			return updateRuntimeAppProof(
				context,
				workItem,
				input,
				input.runtimeAppProof,
			);

		const triagedWork = await trySpecificationTriage(context, workItem, input);
		if (triagedWork !== undefined) return triagedWork;

		if (input.idleReassignment)
			return updateIdleReassignment(
				context,
				workItem,
				input,
				input.idleReassignment,
			);

		const { workItemSpecificationActor } =
			await import("./specification-policy");
		const actor = await workItemSpecificationActor(context, workItem, input);
		const workspaceId =
			input.workspaceId === workItem.workspaceId
				? undefined
				: input.workspaceId;
		if (workspaceId !== undefined) {
			if (workItem.workspaceId)
				await requireTaskWorkspace(
					context,
					workItem.orgId,
					workItem.workspaceId,
					"Moving tasks",
				);
			if (workspaceId)
				await requireTaskWorkspace(context, workItem.orgId, workspaceId);
		}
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
		if (input.planning?.repeats)
			requireRepeatableTask(input.planning.repeats, {
				executorType:
					input.executorReference === undefined
						? workItem.executorType
						: (input.executorReference?.type ?? null),
				dueDate: input.dueDate === undefined ? workItem.dueDate : input.dueDate,
				metadata: workItem.metadata,
			});
		const repeatDates = await tediRepeatDates(context, workItem, input, actor);
		const adoptChildDelegation = await validateSpecificationGovernance(
			context,
			workItem,
			input,
			actor,
		);
		try {
			// A tedi would do the open copy on its day, so ending the repeat takes
			// that back too. A run under way is finished first.
			if (
				input.planning?.repeats === null &&
				tediRepeat(workItem) &&
				!workItem.handedInAt &&
				!(await hasLiveRun(context.db, workItem))
			)
				return await cancelWorkItem(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					actor,
					reason: "It was set to stop repeating before this run.",
					expectedWorkItemVersion: workItem.version,
				});
			const purpose = await resolveSpecificationPurposeUpdate(
				context,
				workItem,
				input,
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
			// A person who starts a reopened task starts its tedi again.
			const startsReopened =
				isReopenedHold(workItem) &&
				!workItem.handedInAt &&
				input.laneDispatch?.state === "ready";
			const startsTedi =
				(startsReopened ||
					(executorReference?.type === "tedi" &&
						(workItem.executorType !== "tedi" ||
							workItem.executorId !== executorReference.id))) &&
				personStartsTedi(context, actor);
			// The person who gave the task hears when the one who does it moves it.
			const movesOwnDates =
				(input.dueDate !== undefined || input.startAt !== undefined) &&
				actor.type === "user" &&
				humanHandInAssignee(workItem) === actor.id;
			const datesToldTo = movesOwnDates
				? await taskGiver(context.db, {
						orgId: workItem.orgId,
						workItemId: workItem.id,
						exceptUserId: actor.id,
						repeatsSetBy: workItem.metadata?.repeatsSetBy,
					})
				: null;
			const update = (async () => {
				const updated = await updateWorkItemSpecification(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					actor,
					executorReference,
					laneDispatch: input.laneDispatch,
					planning: input.planning,
					projectId: input.projectId,
					workspaceId,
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
					...repeatDates,
					durationDays: input.durationDays,
					datesToldTo,
					delegationDepth: input.delegationDepth,
					maxAttempts: input.maxAttempts,
					rootWorkItemId: input.rootWorkItemId,
					rootGoal: input.rootGoal,
					budgetShareMicros: input.budgetShareMicros,
					updatedAt: new Date().toISOString(),
				});
				if (startsTedi)
					await startAssignedTedi(
						context,
						updated,
						actor,
						undefined,
						isReopenedHold(workItem),
					);
				return updated;
			})();
			// As on acceptance: a closed page must not strand the task unstarted.
			if (startsTedi) context.waitUntil?.(update.catch(() => undefined));
			return await update;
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
