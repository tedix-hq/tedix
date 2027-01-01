import { setCompletedWorkArchive } from "@tedix/db/queries/work-items/work-item-archive";
import { excludedAgentReviewProjectId } from "../../../services/agent-review-access";
import { resolveOsWorkspaceContentViewer } from "../../../services/os-workspace-visibility";
import { requireOrgId } from "../../org-scope";
import { createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { verifiedWorkFactoryMutator } from "./access-guards";
import { authOs } from "./work-authorization";

export const setCompletedArchiveProcedure = authOs.setCompletedArchive
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"An active organization owner or admin can archive and restore completed Work",
			},
			"mcp:work.admin",
		),
	)
	.handler(async ({ context, input }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedWorkFactoryMutator(context, orgId);
		const [viewer, excludeProjectId] = await Promise.all([
			resolveOsWorkspaceContentViewer(context),
			excludedAgentReviewProjectId(context, orgId),
		]);
		const changed = await setCompletedWorkArchive(context.db, {
			...input,
			orgId,
			actor,
			viewer,
			excludeProjectId,
		});
		if (changed !== input.items.length)
			throw createError(
				ErrorCodes.CONFLICT,
				"The selection changed or includes an unavailable task. Refresh Work and select the tasks again.",
			);
		return { changed };
	});
