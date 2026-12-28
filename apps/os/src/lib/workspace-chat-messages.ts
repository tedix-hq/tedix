/**
 * One message to a workspace chat, sent without the chat screen: the page's
 * browser-agent tools use it. A new chat opens in the person's private
 * workspace, like one they start in Chat.
 */
import {
	parseTediChatConversationId,
	tediChatConversationId,
} from "./chat-tedi-conversations";
import {
	CHAT_OPEN_TIMEOUT_MS,
	ChatWaitTimeoutError,
	followChatTurn,
	isWaiting,
	isWorking,
	turnAnswer,
	untilChat,
} from "./chat-turn-follow";
import type {
	createWorkspaceChatClient,
	WorkspaceChatClient,
} from "./workspace-chat-client";
import { type ChatTurn, messageAccepted } from "./workspace-chat-state";

/** A browser agent waits this long for the reply, then asks for it later. */
const REPLY_WAIT_MS = 45_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface WorkspaceChatMessageDeps {
	/** The person's private workspace; made on first use. */
	workspaceId(): Promise<string>;
	createClient: typeof createWorkspaceChatClient;
}

export interface WorkspaceChatMessageResult {
	conversationId: string;
	/** The message's turn; read it with the conversation id. */
	runId: string;
	status: "running" | "waiting" | "completed" | "failed" | "cancelled";
	content?: string;
}

/** The same key gives the same id, so a repeated send is one message. */
async function idFor(key: string): Promise<string> {
	if (UUID.test(key)) return key.toLowerCase();
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
	);
	const hex = Array.from(digest.subarray(0, 16), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return hex.replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, "$1-$2-8$3-8$4-$5");
}

const hasMessage = (turn: ChatTurn, messageId: string) =>
	turn.turnId === messageId ||
	turn.added?.some((message) => message.messageId === messageId) === true;

function turnResult(
	turn: ChatTurn,
	conversationId: string,
	runId: string,
): WorkspaceChatMessageResult {
	const content = turnAnswer(turn, conversationId);
	return {
		conversationId,
		runId,
		status: isWaiting(turn)
			? "waiting"
			: isWorking(turn)
				? "running"
				: turn.status === "error"
					? "failed"
					: turn.status === "cancelled"
						? "cancelled"
						: "completed",
		...(content ? { content } : {}),
	};
}

async function opened(client: WorkspaceChatClient, signal?: AbortSignal) {
	await untilChat(
		client,
		({ connection }) => connection.phase === "open" || undefined,
		CHAT_OPEN_TIMEOUT_MS,
		"Chat could not connect. Try again.",
		signal,
	);
}

/** Where a message stands in a chat, or null when the chat does not have it. */
export async function readWorkspaceChatMessage(
	deps: Pick<WorkspaceChatMessageDeps, "createClient">,
	input: { conversationId: string; runId: string; signal?: AbortSignal },
): Promise<WorkspaceChatMessageResult | null> {
	const chat = parseTediChatConversationId(input.conversationId);
	if (!chat) return null;
	const client = deps.createClient(chat);
	try {
		return await untilChat(
			client,
			({ connection, catchingUp, state }) => {
				if (connection.phase !== "open" || catchingUp) return undefined;
				const turn = state.turns.find((item) => hasMessage(item, input.runId));
				if (turn) return turnResult(turn, input.conversationId, input.runId);
				// Sent while another reply was being written: it starts after that.
				return state.queued.some((item) => item.messageId === input.runId)
					? {
							conversationId: input.conversationId,
							runId: input.runId,
							status: "running" as const,
						}
					: null;
			},
			CHAT_OPEN_TIMEOUT_MS,
			"Chat could not connect. Try again.",
			input.signal,
		);
	} finally {
		client.close();
	}
}

export async function sendWorkspaceChatMessage(
	deps: WorkspaceChatMessageDeps,
	input: {
		text: string;
		/** `ws:{workspace}:{chat}`; without it a new private chat starts. */
		conversationId?: string;
		tediId?: string;
		idempotencyKey?: string;
		signal?: AbortSignal;
	},
): Promise<WorkspaceChatMessageResult> {
	const named = parseTediChatConversationId(input.conversationId);
	if (input.conversationId && !named)
		throw new Error("This conversation id is not a workspace chat.");
	const messageId = input.idempotencyKey
		? await idFor(input.idempotencyKey)
		: crypto.randomUUID();
	const chat = named ?? {
		workspaceId: await deps.workspaceId(),
		conversationId: messageId,
	};
	const conversationId = tediChatConversationId(
		chat.workspaceId,
		chat.conversationId,
	);
	if (input.idempotencyKey) {
		const sent = await readWorkspaceChatMessage(deps, {
			conversationId,
			runId: messageId,
			signal: input.signal,
		});
		if (sent) return sent;
	}
	input.signal?.throwIfAborted();
	const client = deps.createClient({
		workspaceId: chat.workspaceId,
		conversationId: named ? chat.conversationId : null,
		newId: () => messageId,
	});
	try {
		await opened(client, input.signal);
		const runId = client.sendTurn({
			text: input.text,
			...(named ? {} : { newConversationId: chat.conversationId }),
			...(input.tediId
				? { tediId: input.tediId }
				: named
					? {}
					: { answerer: "agent" as const }),
		});
		try {
			await followChatTurn(client, {
				...chat,
				turnId: runId,
				signal: input.signal,
				timeoutMs: REPLY_WAIT_MS,
			});
		} catch (error) {
			if (!(error instanceof ChatWaitTimeoutError)) throw error;
			// Nothing came back for the message, not even that it was received.
			if (!messageAccepted(client.getSnapshot().state, runId))
				throw new Error(
					`The chat did not confirm the message. Send it again with idempotencyKey "${messageId}"; it is not sent twice.`,
				);
		}
		const turn = client
			.getSnapshot()
			.state.turns.find((item) => hasMessage(item, runId));
		return turn
			? turnResult(turn, conversationId, runId)
			: { conversationId, runId, status: "running" };
	} finally {
		client.close();
	}
}
