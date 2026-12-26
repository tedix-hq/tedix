import type {
	ChatImportConfirmInput,
	ChatImportRefreshInput,
	ChatImportRefreshOutcome,
	SavedChatImport,
} from "@tedix/api-contract/schemas/chat-import";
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

async function importOwner(context: BaseContext, organizationId: string) {
	if (
		context.authType !== "user" ||
		!context.user?.sub ||
		context.tediId ||
		context.externalAgentPrincipalId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Sign in as a member to import a chat.",
		);
	const member = await getRequestOrganizationMembership(
		context,
		organizationId,
		context.user.sub,
	);
	if (member?.status !== "active")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only an active member can import a chat.",
		);
	return requirePrivateOwner(context);
}

type Scope = { organizationId: string; workspaceId: string };
interface ChatImportRuntime {
	importExternalConversation(
		scope: Scope,
		userId: string,
		input: ChatImportConfirmInput,
	): Promise<boolean | "already_imported" | "file_unavailable">;
	findChatImports(
		scope: Scope,
		userId: string,
		threadId: string,
	): Promise<SavedChatImport[] | null>;
	refreshChatImport(
		scope: Scope,
		userId: string,
		input: ChatImportRefreshInput,
	): Promise<ChatImportRefreshOutcome>;
}

/** The caller's private Chats workspace, the only place imports live. */
async function importTarget(context: BaseContext) {
	const organizationId = requireOrgId(context);
	const userId = await importOwner(context, organizationId);
	const runtime = context.env.WORKSPACE_RUNTIME as unknown as
		| ChatImportRuntime
		| undefined;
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
		"Your Chats workspace must be private to you before you can import a conversation.",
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

function refused(reason: keyof typeof REFUSALS) {
	return createError(ErrorCodes.CONFLICT, REFUSALS[reason]);
}

export const confirmImport = authorOs.conversations.confirmImport.handler(
	async ({ context, input }) => {
		const { runtime, scope, userId } = await importTarget(context);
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
		const { runtime, scope, userId } = await importTarget(context);
		const imports = await runtime.findChatImports(
			scope,
			userId,
			input.threadId,
		);
		if (!imports) throw refused("not_private");
		return { workspaceId: scope.workspaceId, imports };
	},
);

export const refreshImport = authorOs.conversations.refreshImport.handler(
	async ({ context, input }) => {
		const { runtime, scope, userId } = await importTarget(context);
		const outcome = await runtime.refreshChatImport(scope, userId, input);
		if (outcome !== "saved") throw refused(outcome);
		return {
			workspaceId: scope.workspaceId,
			conversationId: input.conversationId,
		};
	},
);
