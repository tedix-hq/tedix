import { DRAFT_PREVIEW_TOOL } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { BaseContext } from "../orpc";
import type {
	OwnerApprovalCaller,
	OwnerApprovalInput,
	RequestingTedi,
	StageResult,
} from "./owner-approval-types";

/**
 * A tedi showing a website draft to the person who asked for it, beside a chat
 * nobody else can open. It changes nothing and the gateway withholds the link,
 * so it needs no card. Anything else falls through to the ordinary one.
 * Runs after the requester was checked to be an active owner or admin.
 */
export async function allowPrivateDraftPreview(
	context: BaseContext,
	input: OwnerApprovalInput,
	tedi: RequestingTedi | undefined,
	caller: OwnerApprovalCaller,
): Promise<StageResult> {
	const userId = input.userId;
	if (
		input.draftPreview !== "link_withheld" ||
		!tedi ||
		!userId ||
		caller.egress ||
		input.target.transport !== "mcp" ||
		input.target.mcpToolName !== DRAFT_PREVIEW_TOOL
	)
		return undefined;
	const scope = {
		organizationId: input.organizationId,
		workspaceId: tedi.workspaceId,
	};
	const [workspace, permissions] = await Promise.all([
		getOsWorkspace(context.db, scope),
		loadOsWorkspacePermissionRows(context.db, {
			...scope,
			collaborators: false,
		}),
	]);
	if (
		workspace?.status !== "active" ||
		!workspaceOnlyOpenableBy({
			userId,
			workspace,
			edges: permissions.edges,
			links: permissions.links,
			alsoAllowed: [tedi.tediId],
		})
	)
		return undefined;
	return {
		approved: true,
		status: "private_preview",
		url: caller.origin,
		approvedUserId: userId,
	};
}
