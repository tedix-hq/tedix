import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { isAppRuntimeManifest } from "@tedix/api-contract/utils/app-runtime";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import { getOsCollaborationProposal } from "@tedix/db/queries/os-workspaces/collaboration";
import type { OsCollaborationProposalRow } from "@tedix/db/schema/os-collaboration-proposals";
import { resolveOsWorkspacePrincipal } from "../../services/os-workspace-visibility";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireWorkspace } from "./workspace-guards";
import { queryDb } from "./workspace-request-context";

export async function requireCollaborationProposal(
	context: BaseContext,
	proposalId: string,
): Promise<OsCollaborationProposalRow> {
	const organizationId = requireOrgId(context);
	const proposal = await getOsCollaborationProposal(queryDb(context), {
		organizationId,
		proposalId,
	});
	if (!proposal) {
		throw createError(
			ErrorCodes.NOT_FOUND,
			"OS collaboration proposal not found",
		);
	}
	// A proposal in a private workspace is as private as the workspace.
	await requireWorkspace(context, proposal.workspaceId);
	return proposal;
}

export async function appDraftRole(context: BaseContext, workspaceId: string) {
	if (context.authType === "user") {
		const access = await requireWorkspaceCollaboratorAccess(
			context,
			workspaceId,
			"app.connect",
		);
		return access.role;
	}
	const principal = await resolveOsWorkspacePrincipal(context);
	return principal
		? readWorkspaceRuntimeRole(
				queryDb(context),
				{ organizationId: requireOrgId(context), workspaceId },
				principal,
			)
		: null;
}

export async function requireAppDraftBuilder(
	context: BaseContext,
	proposal: OsCollaborationProposalRow,
) {
	if (proposal.documentType !== "gadget") return;
	let content: unknown;
	try {
		content = JSON.parse(proposal.content);
	} catch {
		// Unreadable content cannot establish a manifest-only proposal.
	}
	if (
		content &&
		typeof content === "object" &&
		!("manifest" in content) &&
		!("files" in content)
	) {
		const manifest = OsGadgetManifestSchema.safeParse(content);
		if (manifest.success && !isAppRuntimeManifest(manifest.data)) return;
	}
	if ((await appDraftRole(context, proposal.workspaceId)) !== "build")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"App draft decisions require build access",
		);
	if (content === undefined)
		throw createError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			"The saved app draft is unreadable. Create a new draft.",
		);
}
