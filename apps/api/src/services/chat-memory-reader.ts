import {
	CHAT_SESSION_HEADER,
	chatSessionKey,
} from "@tedix/api-contract/utils/runtime-identity";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import type { RecallScope } from "@tedix/db/queries/memory-graph/recall-types";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { BaseContext } from "../rpc/orpc";
import { readsAsTediRuntime } from "./decision-reader";

/** The chat an organization tedi's runtime is answering in, if it is in one. */
export async function organizationTediChat(
	context: BaseContext,
	inputTediId: string | undefined,
): Promise<{ tediId: string; sessionKey: string } | undefined> {
	const sessionKey = chatSessionKey(context.headers?.get(CHAT_SESSION_HEADER));
	const tediId = context.tediId ?? inputTediId;
	if (!sessionKey || !tediId || !context.organizationId) return undefined;
	const tedi = await getTediByIdForOrganization(
		context.db,
		tediId,
		context.organizationId,
	);
	// A personal tedi answers only its owner, so its own memory is theirs.
	return tedi && !(tedi.scope === "personal" && tedi.ownerUserId)
		? { tediId, sessionKey }
		: undefined;
}

/**
 * Whose chats the tedi may remember in the chat it answers in: that chat, and
 * where one person alone reads it, the others that person can open.
 */
export async function chatMemoryReader(
	context: BaseContext,
	inputTediId: string | undefined,
): Promise<RecallScope["chatReader"]> {
	const tediId = context.tediId ?? inputTediId;
	if (!tediId || !readsAsTediRuntime(context, tediId)) return undefined;
	const chat = await organizationTediChat(context, tediId);
	if (!chat) return undefined;
	const alone = { sessionKey: chat.sessionKey, userIds: [] };
	const workspaceId = /^workspace:([^:]+)/.exec(chat.sessionKey)?.[1];
	if (!workspaceId) return alone;
	const scope = { organizationId: context.organizationId!, workspaceId };
	const [workspace, permissions] = await Promise.all([
		getOsWorkspace(context.db, scope),
		loadOsWorkspacePermissionRows(context.db, {
			...scope,
			collaborators: false,
		}),
	]);
	const userId = workspace?.ownerUserId;
	return workspace &&
		userId &&
		workspaceOnlyOpenableBy({
			userId,
			workspace,
			edges: permissions.edges,
			links: permissions.links,
		})
		? { ...alone, userIds: [userId] }
		: alone;
}
