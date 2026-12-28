import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import { listKernelConversationGrantsByConversation } from "@tedix/db/queries/kernel-conversation-access";
import {
	listWorkspaceTediBuildIds,
	readWorkspaceUserAccessMany,
} from "@tedix/db/queries/os-workspace-access/batch-reads";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { requireCollaboratorIdentity } from "../../../services/workspace-collaborator-access";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { chatWorkspaceId } from "../kernel/conversation-ids";

/**
 * Which of these chats the caller may read, by the rules of
 * `ensureHomeConversationAccess`, in a number of reads that does not grow with
 * the list. A chat the caller may not read is left out. A failed read throws.
 */
export async function readableConversationIds(
	context: BaseContext,
	input: {
		organizationId: string;
		rows: readonly { conversationId: string; workspaceId: string | null }[];
	},
): Promise<Set<string>> {
	const { organizationId, rows } = input;
	if (rows.length === 0) return new Set();
	const userId = (context.descopeUserId ?? context.user?.sub)?.trim();
	const [grants, chatWorkspaces] = await Promise.all([
		readGrants(
			context,
			organizationId,
			rows.map((row) => row.conversationId),
		),
		readChatWorkspaceIds(context, organizationId, [
			...new Set(rows.flatMap((row) => rowWorkspaceId(row) ?? [])),
		]),
	]);
	return new Set(
		rows
			.filter((row) => {
				// No grants means the whole organization may read. Every grant
				// level includes reading.
				const chatGrants = grants.get(row.conversationId);
				if (
					chatGrants &&
					!(
						userId &&
						chatGrants.some((grant) => grant.granteeDescopeUserId === userId)
					)
				)
					return false;
				const workspaceId = rowWorkspaceId(row);
				return !workspaceId || chatWorkspaces.has(workspaceId);
			})
			.map((row) => row.conversationId),
	);
}

const rowWorkspaceId = (row: {
	conversationId: string;
	workspaceId: string | null;
}) => row.workspaceId ?? chatWorkspaceId(row.conversationId);

async function readGrants(
	context: BaseContext,
	organizationId: string,
	conversationIds: string[],
) {
	try {
		return await listKernelConversationGrantsByConversation(context.db, {
			organizationId,
			conversationIds,
		});
	} catch (error) {
		// Fail closed: a read failure must never look like "no grants".
		console.error({
			component: "api.kernel.conversation-access",
			event: "conversation_access_lookup_failed",
			exception: safeExceptionTopology(error),
		});
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Conversation access is temporarily unavailable. Try again.",
		);
	}
}

/** The active workspaces of this organization where the caller may use chat. */
async function readChatWorkspaceIds(
	context: BaseContext,
	organizationId: string,
	workspaceIds: string[],
): Promise<Set<string>> {
	if (workspaceIds.length === 0) return new Set();
	const callerId = collaboratorId(context);
	if (!callerId) return new Set();
	if (context.authType !== "user")
		return new Set(
			organizationId === context.organizationId &&
				operationAllowed("build", "app.chat")
				? await listWorkspaceTediBuildIds(context.db, organizationId, callerId)
				: [],
		);
	const access = await readWorkspaceUserAccessMany(
		context.db,
		organizationId,
		callerId,
		workspaceIds,
	);
	return new Set(
		[...access].flatMap(([id, { role }]) =>
			operationAllowed(role, "app.chat") ? [id] : [],
		),
	);
}

/** API keys and other callers that are no workspace participant get null. */
function collaboratorId(context: BaseContext): string | null {
	try {
		return requireCollaboratorIdentity(context);
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			error.code === ErrorCodes.FORBIDDEN
		)
			return null;
		throw error;
	}
}
