import { z } from "zod";
import { CallNotApplied } from "./call-failure";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";
import { workspaceSessionAccess } from "./session-access";
import type { createWorkspaceActivity } from "./workspace-activity";
import { ChatTitleError } from "./workspace-conversation-title";
import type { createWorkspaceConversations } from "./workspace-conversations";
import type { createWorkspacePersonChats } from "./workspace-person-chats";
import { canReadPrivateMemoryChat } from "./workspace-private-memory";
import type { TurnRow } from "./workspace-chat-rows";
import { personChatsStub, workspaceStub } from "./workspace-service-stubs";

const chatTarget = z.string().min(1);
export const OrganizeChatSchema = z.union([
	z.strictObject({
		id: chatTarget,
		action: z.literal("rename"),
		title: z.string().trim().min(1).max(80),
	}),
	z.strictObject({
		id: chatTarget,
		action: z.enum([
			"pin",
			"unpin",
			"archive",
			"restore",
			"stop_reply",
			"regenerate_title",
		]),
	}),
]);
export type OrganizeChat = z.infer<typeof OrganizeChatSchema>;

export interface ManagedChat {
	id: string;
	title: string | null;
	pinned: boolean;
	archived: boolean;
}

export type OrganizeChatResult =
	| { id: string; action: OrganizeChat["action"]; title?: string }
	| { refused: string };

const NO_ACCESS =
	"The person cannot change chats in that workspace, or it could not be checked just now.";

/** A chat of another workspace is named `ws:<workspace>:<chat>`. */
export const chatKey = (workspaceId: string, chatId: string) =>
	`ws:${workspaceId}:${chatId}`;

/** Where the chat an agent named is kept; a plain id is in this workspace. */
export function chatAddress(scope: WorkspaceScope, id: string) {
	const [, workspaceId, chatId] = /^ws:([^:]+):(.+)$/.exec(id) ?? [];
	return workspaceId && chatId
		? { workspaceId, chatId, here: workspaceId === scope.workspaceId }
		: { workspaceId: scope.workspaceId, chatId: id, here: true };
}

/**
 * Lists and organizes this workspace's chats for a person's agent, with the
 * same operations as the chat list. An agent in another workspace of the
 * person comes in through the `person…` calls, which check their access here.
 */
export function createWorkspaceChatManagement(host: {
	env: WorkspaceEnv;
	bindScope(scope: WorkspaceScope): void;
	store: WorkspaceStorage;
	conversations: Pick<
		ReturnType<typeof createWorkspaceConversations>,
		| "regenerateTitle"
		| "renameConversation"
		| "archiveConversation"
		| "pinConversation"
		| "conversationTitles"
		| "deleteConversation"
		| "hasConversation"
	>;
	cancelTurn(scope: WorkspaceScope, turnId: string): Promise<boolean>;
	activity: Pick<
		ReturnType<typeof createWorkspaceActivity>,
		"serializeActivity"
	>;
	personChats: Pick<
		ReturnType<typeof createWorkspacePersonChats>,
		"flushPersonChats"
	>;
}) {
	function listChats(
		userId: string,
		{ archived = false, after = "" }: { archived?: boolean; after?: string },
	): ManagedChat[] {
		return host.store
			.exec<{ id: string; title: string | null; pinned_at: string | null }>(
				"SELECT id, title, pinned_at FROM conversations WHERE id > ? AND (archived_at IS NOT NULL) = ? ORDER BY id LIMIT 100",
				after,
				Number(archived),
			)
			.filter(({ id }) => canReadPrivateMemoryChat(host.store, id, userId))
			.map(({ id, title, pinned_at }) => ({
				id,
				title,
				pinned: pinned_at !== null,
				archived,
			}));
	}

	/** `currentId` is the chat the agent answers in, whose reply it cannot stop. */
	async function organizeChat(
		scope: WorkspaceScope,
		userId: string,
		change: OrganizeChat,
		currentId?: string,
	) {
		const { id: conversationId, action } = change;
		const [row] = host.store.exec<{ archived_at: string | null }>(
			"SELECT archived_at FROM conversations WHERE id = ?",
			conversationId,
		);
		if (
			!row ||
			(row.archived_at !== null) !== (action === "restore") ||
			!canReadPrivateMemoryChat(host.store, conversationId, userId)
		)
			throw new CallNotApplied(
				"Check the chat list and choose a matching chat.",
			);
		if (change.action === "stop_reply") {
			const [running] = host.store.exec<{ turn_id: string }>(
				"SELECT turn_id FROM turns WHERE conversation_id = ? AND status = 'running' LIMIT 1",
				conversationId,
			);
			if (conversationId === currentId || !running)
				throw new CallNotApplied(
					"Choose another chat that has a reply running.",
				);
			await host.cancelTurn(scope, running.turn_id);
		} else if (change.action === "rename")
			host.conversations.renameConversation(scope, {
				conversationId,
				title: change.title,
			});
		else if (action === "regenerate_title") {
			const title = await host.conversations
				.regenerateTitle(scope, { conversationId, userId })
				.catch((error: unknown) => {
					throw error instanceof ChatTitleError
						? new CallNotApplied(error.message)
						: error;
				});
			return { id: conversationId, action, title };
		} else if (action === "pin" || action === "unpin")
			host.conversations.pinConversation(scope, {
				conversationId,
				pinned: action === "pin",
			});
		else
			host.conversations.archiveConversation(scope, {
				conversationId,
				archived: action === "archive",
			});
		return { id: conversationId, action };
	}

	/** The same right the chat list needs to change a chat here. */
	const mayManage = async (scope: WorkspaceScope, userId: string) => {
		host.bindScope(scope);
		return (
			(await workspaceSessionAccess(
				host.env,
				{ scope, actorId: userId, actorKind: "user", scopes: null },
				true,
			)) === "allowed"
		);
	};

	async function listPersonManagedChats(
		scope: WorkspaceScope,
		userId: string,
		input: { archived?: boolean; after?: string },
	): Promise<ManagedChat[] | null> {
		return (await mayManage(scope, userId)) ? listChats(userId, input) : null;
	}

	/** Which of these chats the person can open here. */
	async function personManagedChatIds(
		scope: WorkspaceScope,
		userId: string,
		ids: string[],
	): Promise<string[]> {
		return (await mayManage(scope, userId))
			? host.conversations
					.conversationTitles(scope, ids)
					.map(({ id }) => id)
					.filter((id) => canReadPrivateMemoryChat(host.store, id, userId))
			: [];
	}

	async function organizePersonChat(
		scope: WorkspaceScope,
		userId: string,
		change: OrganizeChat,
	): Promise<OrganizeChatResult> {
		if (!(await mayManage(scope, userId))) return { refused: NO_ACCESS };
		try {
			const result = await organizeChat(scope, userId, change);
			// The person's chat list reads the change after this answer.
			await host.activity.serializeActivity(() =>
				host.personChats.flushPersonChats(),
			);
			return result;
		} catch (error) {
			// An error's class does not cross to the workspace that asked.
			if (error instanceof CallNotApplied) return { refused: error.message };
			throw error;
		}
	}

	/** Deletes a chat for good. One that is already gone counts as deleted. */
	async function deletePersonChat(
		scope: WorkspaceScope,
		userId: string,
		chatId: string,
	): Promise<{ id: string } | { refused: string }> {
		if (!(await mayManage(scope, userId))) return { refused: NO_ACCESS };
		if (!host.conversations.hasConversation(scope, chatId))
			return { id: chatId };
		if (!canReadPrivateMemoryChat(host.store, chatId, userId))
			return { refused: NO_ACCESS };
		try {
			host.conversations.deleteConversation(scope, chatId);
		} catch (error) {
			const message = error instanceof Error ? error.message : "";
			if (
				message === "This conversation is being moved" ||
				message === "Stop the reply before you delete this conversation"
			)
				return { refused: message };
			throw error;
		}
		await host.activity.serializeActivity(() =>
			host.personChats.flushPersonChats(),
		);
		return { id: chatId };
	}

	return {
		listChats,
		organizeChat,
		listPersonManagedChats,
		personManagedChatIds,
		organizePersonChat,
		deletePersonChat,
	};
}

/** The chats of another workspace, for an agent answering this person here. */
export function otherWorkspaceChats(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
	userId: string,
) {
	const there = (workspaceId: string) => ({
		organizationId: scope.organizationId,
		workspaceId,
	});
	return {
		async list(
			workspaceId: string,
			input: { archived?: boolean; after?: string },
		): Promise<ManagedChat[]> {
			const target = there(workspaceId);
			const chats = await workspaceStub(env, target).listPersonManagedChats(
				target,
				userId,
				input,
			);
			if (!chats) throw new CallNotApplied(NO_ACCESS);
			return chats.map((chat) => ({
				...chat,
				id: chatKey(workspaceId, chat.id),
			}));
		},
		async organize(
			workspaceId: string,
			change: OrganizeChat,
		): Promise<Exclude<OrganizeChatResult, { refused: string }>> {
			const target = there(workspaceId);
			const result = await workspaceStub(env, target).organizePersonChat(
				target,
				userId,
				change,
			);
			if ("refused" in result) throw new CallNotApplied(result.refused);
			return { ...result, id: chatKey(workspaceId, change.id) };
		},
		async exists(workspaceId: string, ids: string[]): Promise<boolean> {
			const target = there(workspaceId);
			const found = await workspaceStub(env, target).personManagedChatIds(
				target,
				userId,
				ids,
			);
			return ids.every((id) => found.includes(id));
		},
	};
}

/** The chat an approval card for `organize` is about, by its name. */
export async function organizedChatTarget(
	host: {
		env: WorkspaceEnv;
		store: WorkspaceStorage;
		turn(turnId: string): TurnRow | undefined;
	},
	scope: WorkspaceScope,
	turnId: string,
	input: unknown,
): Promise<{ id: string; title: string } | null> {
	const change = OrganizeChatSchema.safeParse(input).data;
	const origin = host.turn(turnId);
	if (!change || origin?.actor_kind !== "user") return null;
	const { workspaceId, chatId, here } = chatAddress(scope, change.id);
	const owner = {
		organizationId: scope.organizationId,
		userId: origin.actor_id,
	};
	// The person's own list, so a chat they never saw stays unnamed.
	const title = here
		? host.store.exec<{ title: string | null }>(
				"SELECT title FROM conversations WHERE id = ?",
				chatId,
			)[0]?.title
		: (
				await personChatsStub(host.env, owner)
					.listPersonChats(owner)
					.catch(() => [])
			).find(
				(chat) =>
					chat.workspaceId === workspaceId && chat.conversationId === chatId,
			)?.title;
	return title ? { id: change.id, title } : null;
}
