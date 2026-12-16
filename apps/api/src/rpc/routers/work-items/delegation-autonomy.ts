import { recordDelegationAutonomyFeedback } from "@tedix/db/queries/work-items/delegation-autonomy";
import { withAuthorization } from "../../orpc-authorization";
import {
	assertWorkItemAccess,
	authOs,
	requireOwnerAdminWorkItemAuthor,
	rethrowWorkControlError,
} from "./policy-helpers";

export const recordDelegationAutonomyFeedbackProcedure =
	authOs.recordDelegationAutonomyFeedback
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"Autonomy corrections require a current organization owner/admin user; machine principals cannot change approval classes",
				},
				"mcp:work.write",
			),
		)
		.handler(async ({ input, context }) => {
			const item = await assertWorkItemAccess(context, input.id);
			const userId = await requireOwnerAdminWorkItemAuthor(
				context,
				item.orgId,
				"Delegation autonomy correction",
			);
			try {
				return await recordDelegationAutonomyFeedback(context.db, {
					orgId: item.orgId,
					workItemId: item.id,
					eventId: input.eventId,
					userId,
					at: new Date().toISOString(),
				});
			} catch (error) {
				return rethrowWorkControlError(error);
			}
		});
