import type { Message } from "@earendil-works/pi-ai";
import type {
	AskedChatMessage,
	AskedChatMessageResult,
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

const NO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Chats the API opens for a person, and the turns it runs there for them. */
export function createWorkspacePersonChatTurns(host: {
	env: WorkspaceEnv;
	ctx: DurableObjectState;
	bindScope(scope: WorkspaceScope): void;
	store: WorkspaceStorage;
	events: SqlEventLedger;
	conversations: Pick<
		ReturnType<typeof createWorkspaceConversations>,
		"archiveConversation" | "ensureConversation" | "hasConversation"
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

	/**
	 * Shows a message the person sent outside the chat, and then each reply of
	 * the run that answers it. The run works elsewhere, so the turn is never
	 * `running` here and nothing in this workspace repeats it after a restart.
	 */
	function recordAskedMessage(
		scope: WorkspaceScope,
		input: AskedChatMessage,
	): Promise<AskedChatMessageResult> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			const { chatId, personId, runId } = input;
			const moved = host.conversationRedirect(scope, chatId);
			if (moved)
				return {
					status: "moved",
					workspaceId: moved.workspaceId,
					chatId: moved.conversationId,
				};
			const access = await workspaceSessionAccess(
				host.env,
				personSession(scope, personId),
				true,
			);
			if (access === "unknown")
				throw new Error("Workspace access could not be checked");
			if (access === "denied") return { status: "gone" };
			const textError = unsavableTextError([
				"reply" in input ? input.reply.text : input.text,
			]);
			if (textError) throw new Error(textError);
			return host.ctx.storage.transactionSync(() => {
				if (host.store.get(`conversation-transfer:${chatId}`) !== undefined)
					return { status: "busy" };
				return "reply" in input
					? saveAskedReply(chatId, runId, input.reply)
					: saveAskedQuestion(scope, input);
			});
		});
	}

	function saveAskedQuestion(
		scope: WorkspaceScope,
		input: Extract<AskedChatMessage, { text: string }>,
	): AskedChatMessageResult {
		const { chatId, personId, runId, text } = input;
		if (host.turn(runId)) return { status: "saved" };
		const now = new Date().toISOString();
		if (host.conversations.hasConversation(scope, chatId)) {
			host.conversations.ensureConversation(chatId, text, now);
			// A new message brings an archived chat back to the list.
			host.conversations.archiveConversation(scope, {
				conversationId: chatId,
				archived: false,
			});
		} else
			host.conversations.ensureConversation(
				null,
				text,
				now,
				null,
				z.uuid().parse(chatId),
			);
		host.store.put("activity-scope", scope);
		const started = host.events.append(chatId, {
			type: "turn.started",
			turnId: runId,
			text,
			asked: input.byAgent ? "agent" : "person",
			authorId: personId,
			authorKind: "person",
			respondingTediId: null,
		});
		host.store.run(
			"INSERT INTO turns (turn_id, conversation_id, started_at, finished_at, status, actor_id, actor_kind, first_seq) VALUES (?, ?, ?, ?, 'finished', ?, 'user', ?)",
			runId,
			chatId,
			now,
			now,
			personId,
			started.seq,
		);
		host.events.append(chatId, {
			type: "turn.finished",
			turnId: runId,
			status: "done",
			durationMs: 0,
		});
		return { status: "saved" };
	}

	function saveAskedReply(
		chatId: string,
		runId: string,
		reply: { messageId: string; text: string },
	): AskedChatMessageResult {
		const turn = host.turn(runId);
		const [started] = host.events.ofTurn(runId, "turn.started");
		// A late reply must not bring back what the person deleted.
		if (
			turn?.conversation_id !== chatId ||
			started?.type !== "turn.started" ||
			!started.asked
		)
			return { status: "gone" };
		const earlier = host.events.ofTurn(runId, "assistant.done");
		if (
			earlier.some(
				(event) =>
					event.type === "assistant.done" &&
					event.messageId === reply.messageId,
			)
		)
			return { status: "saved" };
		const timestamp = Date.now();
		const now = new Date(timestamp).toISOString();
		const saveForModel = (message: Message) =>
			host.store.run(
				"INSERT INTO messages (conversation_id, turn_id, at, message) VALUES (?, ?, ?, ?)",
				chatId,
				runId,
				now,
				JSON.stringify(message),
			);
		// Saved with the first reply, so a question and its answer stay together
		// when the person writes in the chat in between.
		if (!earlier.length)
			saveForModel({
				role: "user",
				content: `${started.asked === "agent" ? "[Message from another agent]\n" : ""}${started.text}`,
				timestamp,
			});
		saveForModel({
			role: "assistant",
			content: [{ type: "text", text: reply.text }],
			timestamp,
			api: "openai-completions",
			provider: "tedix-asked-run",
			model: "home",
			stopReason: "stop",
			usage: NO_USAGE,
		});
		host.store.run(
			"UPDATE turns SET text = ?, finished_at = ? WHERE turn_id = ?",
			reply.text,
			now,
			runId,
		);
		host.conversations.ensureConversation(chatId, started.text, now);
		host.events.append(chatId, {
			type: "assistant.done",
			turnId: runId,
			messageId: reply.messageId,
			text: reply.text,
		});
		host.events.append(chatId, {
			type: "turn.finished",
			turnId: runId,
			status: "done",
			durationMs: timestamp - Date.parse(turn.started_at),
		});
		return { status: "saved" };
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

	return {
		openPersonChat,
		runPersonChatTurn,
		recordAskedMessage,
		startPersonTask,
	};
}
