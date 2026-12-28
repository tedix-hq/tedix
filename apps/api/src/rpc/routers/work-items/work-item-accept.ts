import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import { createError, ErrorCodes } from "../../orpc";
import { asksForNoCodeChange } from "../../../services/work-no-code-outcome";
import {
	assertActiveWorkItemOwner,
	assertWorkItemAccess,
	requireOwnerAdminWorkItemAuthor,
} from "./access-guards";
import { workItemAcceptanceActor } from "./steward-policy";
import { rethrowWorkItemWriteError } from "./work-item-errors";
import { factoryOs } from "./work-authorization";
import { requireFactoryAcceptance } from "../../../services/factory-cycle";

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
			const noCodeOutcome =
				!input.websiteAuthorization &&
				(await asksForNoCodeChange(
					context.env,
					context.db,
					workItem,
					input.acceptanceContract.doneLooksLike,
				));
			return await acceptWorkItem(context.db, {
				noCodeOutcome,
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
