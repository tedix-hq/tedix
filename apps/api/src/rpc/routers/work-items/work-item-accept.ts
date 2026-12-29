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
import {
	isStartedByPerson,
	resolveKernelConversationOrigin,
} from "../kernel/conversation-origin";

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
			const startsAsPerson =
				actor.type === "user" &&
				isStartedByPerson(context) &&
				!context.ownerHostSessionId &&
				resolveKernelConversationOrigin(context) === "human";
			const acceptance = acceptWorkItem(context.db, {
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
				expectedWorkItemVersion:
					input.expectedWorkItemVersion ?? workItem.version,
				applyHumanAcceptanceDefaults: true,
				keepUnfiled: input.keepUnfiled,
				applyProjectDispatchDefault: true,
				acceptedAt: new Date().toISOString(),
			}).then(async (accepted) => {
				if (
					!startsAsPerson ||
					accepted.executorType !== "tedi" ||
					!accepted.executorId ||
					accepted.dispatchState === "held"
				)
					return accepted;
				const { startAcceptedProposal } = await import("./proposal-start");
				await startAcceptedProposal(context, {
					orgId: accepted.orgId,
					workItemId: accepted.id,
					responder: actor,
					acceptedVersion: accepted.version,
					start: {
						kind: "delegate",
						...(accepted.executorId === "tedi"
							? {}
							: { tedi: accepted.executorId }),
						brief: [
							accepted.title,
							accepted.description,
							`Done when: ${input.acceptanceContract.doneLooksLike}`,
						]
							.filter(Boolean)
							.join("\n\n"),
					},
				});
				return accepted;
			});
			// Register before the acceptance write can commit. A disconnect can
			// otherwise strand accepted Work even before we reach the handoff.
			// The RPC still waits for the handoff and reports acceptance errors.
			if (startsAsPerson)
				context.waitUntil?.(acceptance.catch(() => undefined));
			return await acceptance;
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);
