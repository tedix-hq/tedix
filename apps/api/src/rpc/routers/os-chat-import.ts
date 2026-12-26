import type { ChatImportConfirmInput } from "@tedix/api-contract/schemas/chat-import";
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

export const confirmImport = authorOs.conversations.confirmImport.handler(
	async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const userId = await importOwner(context, organizationId);
		const runtime = context.env.WORKSPACE_RUNTIME as
			| (typeof context.env.WORKSPACE_RUNTIME & {
					importExternalConversation(
						scope: { organizationId: string; workspaceId: string },
						userId: string,
						input: ChatImportConfirmInput,
					): Promise<boolean>;
			  })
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
		if (
			!workspace ||
			!(await runtime.importExternalConversation(
				{ organizationId, workspaceId: workspace.id },
				userId,
				input,
			))
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Your Chats workspace must be private to you before you can import a conversation.",
			);
		return { workspaceId: workspace.id, conversationId: input.importId };
	},
);
