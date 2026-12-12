import { organizationLogRuntime } from "../../../services/organization-log";
import { withOrg } from "../../org-scope";
import { createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { mcpOrAuthOs } from "./policy-resolution";
import { authorizeProductionReadCheck } from "./production-read-check";

export const readOrganizationLogRetention =
	mcpOrAuthOs.readOrganizationLogRetention
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"Requires a Connect runner with production-read and an admitted Attempt on a Work Item named by system policy.",
				},
				"connections.read",
			),
		)
		.use(withOrg)
		.handler(async ({ context, input }) => {
			const { workItemId, attemptId, recordDay, archiveDay } = input;
			const { policyRevisionId, requireAttempt } =
				await authorizeProductionReadCheck(
					context,
					input,
					"organization-log-retention",
					"This Work Item is not configured for organization log retention verification",
				);
			const today = new Date().toISOString().slice(0, 10);
			if (recordDay > today || (archiveDay && archiveDay >= today))
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Use a record day no later than today and a completed UTC archive day",
				);

			const unavailable = createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Organization log retention verification is unavailable in workspace-do",
			);
			const runtime = organizationLogRuntime(context.env);
			let read;
			try {
				read = await runtime?.organizationLogRetention(context.organizationId, {
					recordDay,
					archiveDay,
				});
			} catch {
				throw unavailable;
			}
			if (read?.status !== "live") throw unavailable;

			await requireAttempt();
			return { ...read.value, policyRevisionId, workItemId, attemptId };
		});
