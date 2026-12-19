import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { requireOrgId } from "../org-scope";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { verifiedExternalAgent } from "./work-items-external-agent-session";

const authed = implement(osWorkspacesContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(osAudit(OS_WORKSPACES_AUDIT));

type TurnRead = {
	turnId: string;
	conversationId: string;
	status: "running" | "finished" | "failed" | "cancelled" | "waiting";
	text: string | null;
	error: string | null;
	startedAt: string;
	finishedAt: string | null;
	actorKind: string;
	model: string | null;
} | null;

/**
 * A verified agent session (a check confirming what an owner reported) reads
 * turns in the organization's shared workspaces; a person or tedi reads turns
 * in any workspace where they may chat. Private chats stay with their owner.
 */
async function readableWorkspace(context: BaseContext, workspaceId: string) {
	const organizationId = requireOrgId(context);
	const agent = await verifiedExternalAgent(context, organizationId);
	if (agent && !agent.ownerBound) {
		const workspace = await getOsWorkspace(context.db, {
			organizationId,
			workspaceId,
		});
		if (workspace?.status !== "active" || workspace.visibility !== "org")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Agents read chat turns only in the organization's shared workspaces.",
			);
		return { organizationId, workspaceId: workspace.id };
	}
	const { workspace } = await requireWorkspaceCollaboratorAccess(
		context,
		workspaceId,
		"app.chat",
	);
	if (workspace.organizationId !== organizationId)
		throw createError(ErrorCodes.FORBIDDEN, "Workspace not in organization.");
	return { organizationId, workspaceId: workspace.id };
}

export const osWorkspaceChatTurnProcedures = {
	readChatTurn: authed.conversations.readChatTurn
		.use(AUTHZ.osRead)
		.handler(async ({ context, input }) => {
			const scope = await readableWorkspace(context, input.workspaceId);
			const { WORKSPACE_RUNTIME } = context.env as unknown as {
				WORKSPACE_RUNTIME?: {
					readTurn(
						scope: { organizationId: string; workspaceId: string },
						turnId: string,
					): Promise<TurnRead>;
				};
			};
			if (!WORKSPACE_RUNTIME)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Workspace runtime unavailable.",
				);
			const turn = await WORKSPACE_RUNTIME.readTurn(scope, input.turnId);
			if (!turn)
				throw createError(ErrorCodes.NOT_FOUND, "Chat turn not found.");
			return {
				workspaceId: scope.workspaceId,
				conversationId: turn.conversationId,
				turnId: turn.turnId,
				status: turn.status,
				senderKind: turn.actorKind,
				model: turn.model,
				reply: turn.text?.slice(0, 4000) ?? null,
				error: turn.error?.slice(0, 1000) ?? null,
				startedAt: turn.startedAt,
				finishedAt: turn.finishedAt,
			};
		}),
};
