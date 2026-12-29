import { workspaceMachineAccess } from "@tedix/api-contract/schemas/workspace-agent-access";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import { isWorkspaceGuestTediAllowed } from "@tedix/db/queries/os-workspace-access/tedi";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import {
	browserChatKey,
	workspaceChatName,
} from "../../services/browser-chat-key";
import { withOrg } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { ensureHomeConversationAccess } from "./kernel/kernel-event-rows";
import { machinesOs } from "./machines-implementer";
import { verifiedActiveUserMembership } from "./work-items-user-membership";

/**
 * Lets the person's own chat page tell Tedix Desktop which tedi and chat a tab
 * belongs to. It answers under the rules a machine call from that chat
 * meets, and only for a person: with the key, an agent could look for the tab.
 */
export const browserChatProcedure = machinesOs.browserChat
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a signed-in active member with access to edit the Home chat or build in the workspace",
			},
			"mcp:work.read",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const subject = context.user?.sub;
		if (
			context.authType !== "user" ||
			context.tediId ||
			context.externalAgentPrincipalId ||
			context.ownerHostSessionId ||
			context.browserAgentSeat ||
			!subject
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a signed-in person can share a browser tab with a chat",
			);
		const person = await verifiedActiveUserMembership(
			context,
			orgId,
			"active",
			"Sharing a browser tab",
		);
		const { conversationId } = input;
		const direct = input.workspaceId === undefined;
		const conversation = direct
			? await ensureHomeConversationAccess(context, {
					organizationId: orgId,
					conversationId,
					required: "edit",
				})
			: undefined;
		if (
			direct &&
			(!conversation || conversation.archivedAt || conversation.deletedAt)
		)
			return null;
		const workspaceId =
			input.workspaceId ?? conversation?.workspaceId ?? undefined;
		const workspace = workspaceId
			? await getOsWorkspace(context.db, { organizationId: orgId, workspaceId })
			: undefined;
		if (
			workspaceId &&
			(workspace?.status !== "active" ||
				(await readWorkspaceSessionRole(context.db, workspaceId, subject)) !==
					"build")
		)
			return null;
		const tediId =
			input.tediId ?? (direct ? undefined : workspace?.defaultTediId);
		if (!tediId) return null;
		const [tedi, allowed] = await Promise.all([
			getTediByIdForOrganization(context.db, tediId, orgId),
			isWorkspaceGuestTediAllowed(
				context.db,
				orgId,
				{ actorKind: "user", actorId: subject },
				tediId,
			),
		]);
		if (!tedi || tedi.retiredAt || !allowed) return null;
		const sharedOnly =
			!direct && (!workspace || !workspaceMachineAccess(workspace));
		return {
			workspaceId,
			...(sharedOnly ? { sharedOnly: true as const } : {}),
			organization: orgId,
			chat: await browserChatKey(context.env, {
				orgId,
				requester: { type: "tedi", id: tediId },
				personId: person.userId,
				kind: direct ? "direct" : "workspace",
				chat:
					input.workspaceId === undefined
						? conversationId
						: workspaceChatName({
								sharedOnly,
								workspaceId: input.workspaceId,
								userId: subject,
								conversationId,
							}),
			}),
			tedi: { id: tediId, name: tedi.displayName ?? tedi.name },
		};
	});
