import { serviceBindingFetch } from "@tedix/api-client/internal";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import type { AppDraftCatchUpHooks } from "@tedix/db/queries/os-workspaces/collaboration-catch-up";
import type { OsCollaborationProposalRow } from "@tedix/db/schema/os-collaboration-proposals";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { createError, ErrorCodes } from "../rpc/orpc";
import { validateAppSource } from "./os-app-validation";

export async function closeAppDraft(
	env: Pick<CloudflareEnv, "TEDI_SERVICE">,
	proposal: OsCollaborationProposalRow,
	merged: boolean,
) {
	if (
		proposal.documentType !== "gadget" ||
		!OsAppDraftContentSchema.safeParse(JSON.parse(proposal.content)).success
	)
		return;
	const response = await serviceBindingFetch(env.TEDI_SERVICE)(
		"https://tedi-runtime/__internal/workspace-app/close-draft",
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Service-Binding": "true",
			},
			body: JSON.stringify({
				organizationId: proposal.organizationId,
				workspaceId: proposal.workspaceId,
				gadgetId: proposal.documentId,
				proposalId: proposal.id,
				baseRevisionId: proposal.baseRevisionId,
				merged,
			}),
		},
	);
	if (!response.ok)
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"App draft cleanup failed; retry the decision",
		);
}

export function appDraftCatchUpHooks(
	env: Pick<CloudflareEnv, "TEDI_SERVICE">,
): AppDraftCatchUpHooks {
	return {
		async canPublish(content) {
			try {
				await validateAppSource(
					env,
					content.files,
					content.manifest.config?.compatibilityDate,
				);
				return true;
			} catch (error) {
				console.warn("Could not validate app draft for automatic publish", {
					exception: safeExceptionTopology(error),
				});
				return false;
			}
		},
		async onPublished(proposal) {
			try {
				await closeAppDraft(env, proposal, true);
			} catch (error) {
				console.warn("Could not close automatically published app draft", {
					proposalId: proposal.id,
					exception: safeExceptionTopology(error),
				});
			}
		},
	};
}
