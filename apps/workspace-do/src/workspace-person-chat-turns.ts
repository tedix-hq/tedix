import type {
	OpenPersonChat,
	PersonChatTurn,
	PersonChatTurnResult,
	PersonTaskTurn,
} from "@tedix/api-contract/schemas/person-chat-turns";
import { z } from "zod";
import { unsavableTextError } from "./call-failure";
import type { ConversationAddress } from "./conversation-transfer";
import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import {
	assertWorkspaceGuestTedi,
	workspaceSessionAccess,
} from "./session-access";
import type { TurnRow } from "./workspace-chat-rows";
import type { createWorkspaceConversations } from "./workspace-conversations";
import type { WorkspaceDoHost } from "./workspace-do-host";

/** Chats the API opens for a person, and the turns it runs there for them. */
export function createWorkspacePersonChatTurns(host: {
	env: WorkspaceEnv;
	ctx: DurableObjectState;
	bindScope(scope: WorkspaceScope): void;
	store: WorkspaceStorage;
	events: SqlEventLedger;
	conversations: Pick<
		ReturnType<typeof createWorkspaceConversations>,
		"ensureConversation" | "hasConversation"
	>;
	turn: (id: string) => TurnRow | undefined;
	runningTurnIn(conversationId: string): TurnRow | undefined;
	conversationRedirect(
		scope: WorkspaceScope,
		conversationId: string,
	): ConversationAddress | null;
	sendTurn: WorkspaceDoHost["sendTurn"];
}) {
	const personSession = (scope: WorkspaceScope, personId: string) => ({
		scope,
		actorId: personId,
		actorKind: "user",
		scopes: null,
	});

	function openPersonChat(scope: WorkspaceScope, input: OpenPersonChat) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			const chatId = z.uuid().parse(input.chatId);
			const session = personSession(scope, input.personId);
			if ((await workspaceSessionAccess(host.env, session, true)) !== "allowed")
				throw new Error("This person cannot chat in this workspace");
			await assertWorkspaceGuestTedi(
				host.env,
				session,
				input.tediId ?? undefined,
			);
			const textError = unsavableTextError([
				input.title,
				...("notice" in input ? [input.notice] : [input.text, input.reply]),
			]);
			if (textError) throw new Error(textError);
			host.ctx.storage.transactionSync(() => {
				if (
					"notice" in input
						? host.conversations.hasConversation(scope, chatId)
						: host.turn(chatId)
				)
					return;
				const now = new Date().toISOString();
				host.conversations.ensureConversation(
					null,
					input.title,
					now,
					input.tediId,
					chatId,
				);
				host.store.put("activity-scope", scope);
				if ("notice" in input) {
					host.events.append(chatId, {
						type: "reminder.posted",
						turnId: chatId,
						text: input.notice,
						...(input.links?.length ? { links: input.links } : {}),
					});
					return;
				}
				const started = host.events.append(chatId, {
					type: "turn.started",
					turnId: chatId,
					text: input.text,
					authorId: input.personId,
					authorKind: "person",
					respondingTediId: input.tediId,
				});
				host.store.run(
					"INSERT INTO turns (turn_id, conversation_id, started_at, finished_at, status, actor_id, actor_kind, tedi_id, text, first_seq) VALUES (?, ?, ?, ?, 'finished', ?, 'user', ?, ?, ?)",
					chatId,
					chatId,
					now,
					now,
					input.personId,
					input.tediId,
					input.reply,
					started.seq,
				);
				host.events.append(chatId, {
					type: "assistant.done",
					turnId: chatId,
					messageId: chatId,
					text: input.reply,
				});
				host.events.append(chatId, {
					type: "turn.finished",
					turnId: chatId,
					status: "done",
					durationMs: 0,
				});
			});
			return { conversationId: chatId };
		});
	}

	/** Runs one turn for the person who started the chat, like a task they set. */
	function runPersonChatTurn(
		scope: WorkspaceScope,
		input: PersonChatTurn,
	): Promise<PersonChatTurnResult> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			const { chatId, turnId } = input;
			if (host.turn(turnId)?.conversation_id === chatId)
				return { status: "started" };
			const moved = host.conversationRedirect(scope, chatId);
			if (moved)
				return {
					status: "moved",
					workspaceId: moved.workspaceId,
					chatId: moved.conversationId,
				};
			const [person] = host.store.exec<{ actor_id: string }>(
				"SELECT actor_id FROM turns WHERE conversation_id = ? AND actor_kind = 'user' ORDER BY first_seq LIMIT 1",
				chatId,
			);
			if (!person || !host.conversations.hasConversation(scope, chatId))
				return { status: "gone" };
			const access = await workspaceSessionAccess(
				host.env,
				personSession(scope, person.actor_id),
				true,
			);
			if (access === "denied") return { status: "gone" };
			if (access === "unknown")
				throw new Error("Workspace access could not be checked");
			await assertWorkspaceGuestTedi(
				host.env,
				personSession(scope, person.actor_id),
				input.tediId ?? undefined,
			);
			const busy = () =>
				host.runningTurnIn(chatId) !== undefined ||
				host.store.get(`conversation-transfer:${chatId}`) !== undefined;
			if (busy()) return { status: "busy" };
			try {
				await host.sendTurn(
					scope,
					{
						conversationId: chatId,
						actorId: "workspace_object",
						actorKind: "service",
						turnId,
						text: input.text,
						...(input.tediId ? { tediId: input.tediId } : {}),
						scheduledTask: { personId: person.actor_id },
					},
					input.displayText,
				);
			} catch (error) {
				// The person may have written while this turn was being prepared.
				if (busy()) return { status: "busy" };
				throw error;
			}
			return { status: "started" };
		});
	}

	/** Sends a task as the person's own message, in a new chat the first time. */
	function startPersonTask(scope: WorkspaceScope, input: PersonTaskTurn) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			const session = personSession(scope, input.personId);
			if ((await workspaceSessionAccess(host.env, session, true)) !== "allowed")
				throw new Error("This person cannot chat in this workspace");
			await host.sendTurn(scope, {
				newConversationId: input.chatId,
				actorId: input.personId,
				actorKind: "user",
				turnId: input.turnId,
				text: input.text,
			});
		});
	}

	return { openPersonChat, runPersonChatTurn, startPersonTask };
}
