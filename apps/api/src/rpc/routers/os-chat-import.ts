import { ensureDefaultOsWorkspace } from "../../services/os-default-workspace";
import { getRequestOrganizationMembership } from "../org-membership";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	authorOs,
	creator,
	queryDb,
	requirePrivateOwner,
} from "./workspace-library-guards";
import { workspaceRuntime } from "../../services/workspace-runtime";

async function privateChatsOwner(context: BaseContext, organizationId: string) {
	if (
		context.authType !== "user" ||
		!context.user?.sub ||
		context.tediId ||
		context.externalAgentPrincipalId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Sign in as a member to use private Chats.",
		);
	const member = await getRequestOrganizationMembership(
		context,
		organizationId,
		context.user.sub,
	);
	if (member?.status !== "active")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only an active member can use private Chats.",
		);
	return requirePrivateOwner(context);
}

/** The caller's private Chats workspace, the only place imports and reads live. */
export async function privateChatsTarget(context: BaseContext) {
	const organizationId = requireOrgId(context);
	const userId = await privateChatsOwner(context, organizationId);
	const runtime = workspaceRuntime(context.env);
	if (!runtime)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Private Chats is unavailable.",
		);
	const actor = creator(context);
	const workspace = await ensureDefaultOsWorkspace(queryDb(context), {
		organizationId,
		ownerUserId: userId,
		createdByKind: actor.kind,
		createdById: actor.id,
		defaultChats: true,
	});
	if (!workspace) throw refused("not_private");
	return {
		runtime,
		userId,
		scope: { organizationId, workspaceId: workspace.id },
	};
}

const REFUSALS = {
	not_private:
		"Your Chats workspace must be private to you before you can do this.",
	already_imported:
		"This conversation was just imported. Choose the file again to update that chat.",
	missing:
		"This chat is no longer in your private Chats. Choose the file again.",
	busy: "Wait until the reply in this chat is finished, then update it again.",
	changed:
		"This chat was updated in the meantime. Choose the file again to see what is still new.",
	file_unavailable:
		"A chosen file is no longer available. Choose it again, or continue without it.",
} as const;

export function refused(reason: keyof typeof REFUSALS) {
	return createError(ErrorCodes.CONFLICT, REFUSALS[reason]);
}

export const confirmImport = authorOs.conversations.confirmImport.handler(
	async ({ context, input }) => {
		const { runtime, scope, userId } = await privateChatsTarget(context);
		const saved = await runtime.importExternalConversation(
			scope,
			userId,
			input,
		);
		if (saved !== true) throw refused(saved || "not_private");
		return { workspaceId: scope.workspaceId, conversationId: input.importId };
	},
);

export const findImport = authorOs.conversations.findImport.handler(
	async ({ context, input }) => {
		const { runtime, scope, userId } = await privateChatsTarget(context);
		const imports = await runtime.findChatImports(
			scope,
			userId,
			input.threadId,
		);
		if (!imports) throw refused("not_private");
		return { workspaceId: scope.workspaceId, imports };
	},
);

export const listHomeCopies = authorOs.conversations.listHomeCopies.handler(
	async ({ context }) => {
		const { runtime, scope, userId } = await privateChatsTarget(context);
		const copies = await runtime.listHomeChatCopies(scope, userId);
		if (!copies) throw refused("not_private");
		return { copies };
	},
);

export const refreshImport = authorOs.conversations.refreshImport.handler(
	async ({ context, input }) => {
		const { runtime, scope, userId } = await privateChatsTarget(context);
		const outcome = await runtime.refreshChatImport(scope, userId, input);
		if (outcome !== "saved") throw refused(outcome);
		return {
			workspaceId: scope.workspaceId,
			conversationId: input.conversationId,
		};
	},
);
