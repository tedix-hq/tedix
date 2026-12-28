/**
 * Another chat a person linked in their message, read when the agent asks.
 * The sender must have linked it themself and must be able to open it, and a
 * chat only they can open goes into a chat others can open only when they
 * confirmed that while sending.
 */

import {
	parseChatReferenceHref,
	parseChatReferences,
} from "@tedix/api-contract/utils/chat-reference";
import { CallNotApplied } from "./call-failure";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";
import { type ParentChat, readParentChat } from "./workspace-side-chat";
import { workspaceStub } from "./workspace-service-stubs";
import { privateMemoryKey } from "./workspace-private-memory";

export interface ChatReferenceHost {
	readonly env: WorkspaceEnv;
	readonly store: Pick<WorkspaceStorage, "exec" | "get" | "put">;
	onlyOpenableBy(scope: WorkspaceScope, userId: string): Promise<boolean>;
}

const NOT_LINKED =
	"Only a chat the person linked in their own message can be read. Ask them to add it with @.";
const UNCONFIRMED =
	"That chat is private and others can open this one, so it was not read. Ask the person to add it again with @ and confirm sharing it.";
const UNAVAILABLE = "That chat is gone, or the person can't open it.";

/** What the person wrote here themself, as the chat shows it. */
function ownMessages(
	store: ChatReferenceHost["store"],
	conversationId: string,
	userId: string,
) {
	return store
		.exec<{ text: string }>(
			`SELECT json_extract(body, '$.text') AS text FROM events
			WHERE conversation_id = ? AND type IN ('turn.started', 'message.read')
				AND json_extract(body, '$.authorId') = ?
				AND json_extract(body, '$.fromAppId') IS NULL
				AND json_extract(body, '$.importedFrom') IS NULL`,
			conversationId,
			userId,
		)
		.map((row) => row.text ?? "");
}

export async function readReferencedChat(
	host: ChatReferenceHost,
	scope: WorkspaceScope,
	input: { conversationId: string; userId: string; link: unknown },
): Promise<ParentChat> {
	const link = typeof input.link === "string" ? input.link.trim() : "";
	const wanted = parseChatReferenceHref(link) ?? parseChatReferences(link)[0];
	if (!wanted)
		throw new CallNotApplied("Pass the chat's link as it is in the message.");
	const linked = ownMessages(host.store, input.conversationId, input.userId)
		.flatMap(parseChatReferences)
		.filter(
			(reference) =>
				reference.workspaceId === wanted.workspaceId &&
				reference.conversationId === wanted.conversationId,
		);
	if (!linked.length) throw new CallNotApplied(NOT_LINKED);
	const source = {
		organizationId: scope.organizationId,
		workspaceId: wanted.workspaceId,
	};
	const elsewhere = source.workspaceId !== scope.workspaceId;
	if (elsewhere && !linked.some((reference) => reference.shareConfirmed)) {
		// An unreadable audience counts as shared here and private there.
		const [privateHere, privateThere] = await Promise.all([
			host.onlyOpenableBy(scope, input.userId).catch(() => false),
			host.onlyOpenableBy(source, input.userId).catch(() => true),
		]);
		if (!privateHere && privateThere) throw new CallNotApplied(UNCONFIRMED);
	}
	const chat = elsewhere
		? await workspaceStub(host.env, source).readParentChat(
				source,
				wanted.conversationId,
				input.userId,
			)
		: await readParentChat(host, source, wanted.conversationId, input.userId);
	if (!chat) throw new CallNotApplied(UNAVAILABLE);
	if (chat.organizationMemory) {
		if (!(await host.onlyOpenableBy(scope, input.userId)))
			throw new CallNotApplied(
				"This reference contains organization memory read in a private chat. Open it there.",
			);
		host.store.put(privateMemoryKey(input.conversationId), input.userId);
	}
	return chat;
}
