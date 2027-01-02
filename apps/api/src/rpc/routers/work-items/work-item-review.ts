import { restoreCreatorWithdrawnProposal } from "@tedix/db/queries/work-items/creator-withdrawal";
import {
	awaitsHumanTaskOperator,
	humanHandInAssignee,
} from "@tedix/api-contract/schemas/work-item-detail";
import { handInHumanTask } from "@tedix/db/queries/work-items/human-hand-in";
import { verifiedActiveUserMembership } from "../work-items-user-membership";
import { workItemOperatorAuthor } from "./operator-policy";
import {
	assertValidWorkItemProject,
	requireOrgObjective,
	WorkItemProjectError,
} from "@tedix/db/queries/work-items/purpose";
import {
	cancelWorkItem,
	reopenTask,
} from "@tedix/db/queries/work-items/work-item-cancel";
import { restoreWorkItemFiling } from "@tedix/db/queries/work-items/work-item-specification";
import {
	decideEscalatedWorkReview,
	openHistoricalWorkCheck,
	sendBackWorkHandIn,
} from "@tedix/db/queries/work-items/hand-in";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { askAfterPrerequisiteEnded } from "../../../services/ended-prerequisite-questions";
import { withAuthorization } from "../../orpc-authorization";
import { verifiedActiveWorkActor } from "../work-items-principal";
import {
	assertWorkItemAccess,
	requireOwnerAdminWorkItemAuthor,
} from "./access-guards";
import { authOs, factoryOs } from "./work-authorization";
import { workItemStewardActor } from "./steward-policy";
import {
	rethrowWorkItemPurposeError,
	rethrowWorkItemWriteError,
} from "./work-item-errors";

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
			rethrowWorkItemPurposeError(error);
			rethrowWorkItemWriteError(error);
		}
	},
);

export const handInHumanTaskProcedure = authOs.handInHumanTask
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only the active assigned member can hand in a human task",
			},
			"mcp:work.write",
		),
	)
	.handler(async ({ context, input }) => {
		const item = await assertWorkItemAccess(context, input.id);
		const actor = await verifiedActiveWorkActor(context, item.orgId);
		if (actor.type !== "user" || actor.id !== humanHandInAssignee(item))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the assigned person can hand in this task.",
			);
		const member = await verifiedActiveUserMembership(context, item.orgId);
		if (!["member", "owner", "admin"].includes(member.role))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Hand-in requires an active member with write access.",
			);
		try {
			return await handInHumanTask(
				context.db,
				item,
				actor.id,
				input.expectedVersion,
				input.note,
			);
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	});

export async function requireHandInReviewer(
	context: BaseContext,
	item: Awaited<ReturnType<typeof assertWorkItemAccess>>,
) {
	if (context.ownerHostSessionId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the assigned reviewer can decide this hand-in",
		);
	const actor = await verifiedActiveWorkActor(context, item.orgId);
	if (actor.type === "user" && awaitsHumanTaskOperator(item))
		return workItemOperatorAuthor(context, item, "completion");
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
			{ allowOwnedProposal: true, allowCreatorWithdrawal: true },
		);
		if (
			input.hygiene &&
			input.hygiene.expectedWorkItemVersion !== workItem.version
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Work changed before cancellation",
			);
		try {
			const cancelled = await cancelWorkItem(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				actor,
				reason: input.reason,
				expectedWorkItemVersion: workItem.version,
				hygiene: input.hygiene,
				creatorWithdrawal:
					"creatorWithdrawal" in actor && actor.creatorWithdrawal === true,
				cancelledAt: new Date().toISOString(),
			});
			askAfterPrerequisiteEnded(context, workItem.orgId, workItem.id);
			return cancelled;
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const reopenTaskProcedure = authOs.reopenTask
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only an organization owner or admin can reopen a cancelled task",
			},
			"mcp:work.write",
		),
	)
	.handler(async ({ input, context }) => {
		const item = await assertWorkItemAccess(context, input.id);
		const actor = await verifiedActiveWorkActor(context, item.orgId);
		if (actor.type !== "user")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"An organization owner or admin must reopen this task.",
			);
		const userId = await requireOwnerAdminWorkItemAuthor(
			context,
			item.orgId,
			"Reopening a task",
		);
		try {
			return await reopenTask(
				context.db,
				item,
				userId,
				input.expectedWorkItemVersion,
			);
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	});

export const restoreWithdrawnProposalProcedure = authOs.restoreWithdrawnProposal
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only an organization owner or admin can restore a creator-withdrawn proposal",
			},
			"mcp:work.write",
		),
	)
	.handler(async ({ input, context }) => {
		const item = await assertWorkItemAccess(context, input.id);
		const actor = await verifiedActiveWorkActor(context, item.orgId);
		if (actor.type !== "user")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an organization owner or admin can restore a withdrawn proposal",
			);
		const userId = await requireOwnerAdminWorkItemAuthor(
			context,
			item.orgId,
			"Restoring a withdrawn proposal",
		);
		try {
			return await restoreCreatorWithdrawnProposal(context.db, {
				orgId: item.orgId,
				workItemId: item.id,
				actor: { type: "user", id: userId },
				expectedWorkItemVersion: input.expectedWorkItemVersion,
			});
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	});
