/**
 * The quick chat's first target: the agent in the person's private workspace.
 *
 * The widget keeps its own id per thread. The workspace chat takes that id, so
 * the thread is the same chat in the quick chat, in Chat and on a phone.
 */
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import { tediChatConversationId } from "./chat-tedi-conversations";
import {
	CHAT_OPEN_TIMEOUT_MS,
	chatLink,
	followChatTurn,
	hasCards,
	isWaiting,
	isWorking,
	turnAnswer,
	untilChat,
} from "./chat-turn-follow";
import { refusedForCredits } from "./credit-stop-guidance";
import type { createWorkspaceChatClient } from "./workspace-chat-client";
import type { ChatTurn } from "./workspace-chat-state";

/** The model list follows the first hello; without it the default answers. */
const MODELS_TIMEOUT_MS = 3_000;

export interface QuickChatHomeDeps {
	/** The person's private workspace; made on first use. */
	workspaceId(): Promise<string>;
	createClient: typeof createWorkspaceChatClient;
	/** Messages of a thread from before the quick chat used workspace chats. */
	readOlderMessages(conversationId: string): Promise<HomeMessage[]>;
}

type QuickChatMessage = { role: "user" | "assistant"; content: string };

/** A turn the person has not seen an answer to: still running, or over without one. */
export interface QuickChatHomeOpenTurn {
	runId: string;
	status: "running" | "failed";
	failureCode?: "home_turn_failed";
}

/** What the person looks at, attached to the message the way app parts are. */
export function quickChatPageFocus(
	value: unknown,
): WorkspaceChatFocus | undefined {
	if (!value || typeof value !== "object") return undefined;
	const input = value as Record<string, unknown>;
	const text = (raw: unknown, max: number) =>
		typeof raw === "string" ? raw.trim().slice(0, max) : "";
	const pathname = text(input.pathname, 200);
	if (!pathname) return undefined;
	const raw =
		input.entity && typeof input.entity === "object"
			? (input.entity as Record<string, unknown>)
			: {};
	const type = text(raw.type, 64);
	const id = text(raw.id, 128);
	const label = text(raw.label, 160);
	return {
		anchor: pathname,
		label: (label || text(input.title, 120) || pathname).slice(0, 120),
		...(type && id
			? {
					context: JSON.stringify({
						entity: { type, id, ...(label ? { label } : {}) },
					}),
				}
			: {}),
	};
}

function olderConversationId(widgetConversationId: string): string {
	return `home:os:${widgetConversationId}`;
}

/** Follows the reply. One refused for lack of credits is answered with the way on. */
async function follow(
	client: ReturnType<typeof createWorkspaceChatClient>,
	input: Parameters<typeof followChatTurn>[1],
): Promise<{ text: string }> {
	try {
		return await followChatTurn(client, input);
	} catch (error) {
		const turn = client
			.getSnapshot()
			.state.turns.find(({ turnId }) => turnId === input.turnId);
		const text =
			turn && refusedForCredits(turn)
				? turnAnswer(
						turn,
						tediChatConversationId(input.workspaceId, input.conversationId),
					)
				: null;
		if (!text) throw error;
		return { text };
	}
}

export function createQuickChatHome(deps: QuickChatHomeDeps) {
	/** Threads that only exist as older Home chats, found on restore. */
	const older = new Set<string>();
	const reads = new Map<string, Promise<ChatTurn[]>>();

	async function turn(input: {
		conversationId: string;
		text: string;
		pageContext?: unknown;
		/** The model the chat's picker shows. */
		modelRef?: string;
		signal?: AbortSignal;
		/** Answer text as the agent writes it. */
		onDelta?: (text: string) => void;
	}): Promise<{ text: string }> {
		if (older.has(input.conversationId))
			return {
				text: `This is an older chat. ${chatLink("Continue it in Chat", olderConversationId(input.conversationId))}, or start a new one here.`,
			};
		const workspaceId = await deps.workspaceId();
		input.signal?.throwIfAborted();
		const client = deps.createClient({ workspaceId, conversationId: null });
		try {
			await untilChat(
				client,
				({ connection }) => connection.phase === "open" || undefined,
				CHAT_OPEN_TIMEOUT_MS,
				"Chat could not connect. Try again.",
				input.signal,
			);
			const modelId = input.modelRef
				? await untilChat(
						client,
						({ state }) =>
							state.models.length
								? (state.models.find((model) => model.id === input.modelRef)
										?.id ?? null)
								: undefined,
						MODELS_TIMEOUT_MS,
						"",
						input.signal,
					).catch((error: unknown) => {
						if (input.signal?.aborted) throw error;
						return null;
					})
				: null;
			const focus = quickChatPageFocus(input.pageContext);
			const turnId = client.sendTurn({
				text: input.text,
				newConversationId: input.conversationId,
				answerer: "agent",
				...(modelId ? { modelId } : {}),
				...(focus ? { focus } : {}),
			});
			return await follow(client, { ...input, workspaceId, turnId });
		} finally {
			client.close();
		}
	}

	/** The thread's turns, oldest first; empty when the workspace has no such chat. */
	function readTurns(conversationId: string): Promise<ChatTurn[]> {
		const running = reads.get(conversationId);
		if (running) return running;
		// A restore asks for the messages and the open turn at the same time.
		const read = (async () => {
			const client = deps.createClient({
				workspaceId: await deps.workspaceId(),
				conversationId,
			});
			try {
				return await untilChat(
					client,
					(snapshot) =>
						snapshot.connection.phase === "open" && !snapshot.catchingUp
							? snapshot.state.turns
							: undefined,
					CHAT_OPEN_TIMEOUT_MS,
					"Chat could not connect. Try again.",
				);
			} finally {
				client.close();
			}
		})().finally(() => reads.delete(conversationId));
		reads.set(conversationId, read);
		return read;
	}

	async function transcript({
		conversationId,
	}: {
		conversationId: string;
	}): Promise<QuickChatMessage[]> {
		const turns = await readTurns(conversationId);
		if (!turns.length) {
			const messages = await readOlderTranscript(deps, conversationId);
			if (messages.length) older.add(conversationId);
			return messages;
		}
		const workspaceId = await deps.workspaceId();
		const chatId = tediChatConversationId(workspaceId, conversationId);
		return turns.flatMap((item): QuickChatMessage[] => {
			// A report opens with the workspace's own note, not the person's words.
			const asked =
				item.runReport || item.commandReport || item.plainNotice
					? []
					: [item, ...(item.added ?? [])];
			const answer =
				isWorking(item) && !isWaiting(item) ? null : turnAnswer(item, chatId);
			return [
				...asked
					.filter((message) => message.text.trim())
					.map(({ text }) => ({ role: "user" as const, content: text })),
				...(answer ? [{ role: "assistant" as const, content: answer }] : []),
			];
		});
	}

	/**
	 * The newest turn without an answer yet. After a page refresh the widget
	 * shows it as still thinking and follows it, or offers a retry.
	 */
	async function openTurn({
		conversationId,
	}: {
		conversationId: string;
	}): Promise<QuickChatHomeOpenTurn | null> {
		const last = (await readTurns(conversationId)).at(-1);
		if (!last || isWaiting(last) || refusedForCredits(last)) return null;
		if (isWorking(last)) return { runId: last.turnId, status: "running" };
		return last.reply.trim() || hasCards(last)
			? null
			: {
					runId: last.turnId,
					status: "failed",
					failureCode: "home_turn_failed",
				};
	}

	/** Follows an open turn to its answer after a page refresh. */
	async function resume(input: {
		conversationId: string;
		runId: string;
		signal?: AbortSignal;
		onDelta?: (text: string) => void;
	}): Promise<{ text: string }> {
		const workspaceId = await deps.workspaceId();
		input.signal?.throwIfAborted();
		const client = deps.createClient({
			workspaceId,
			conversationId: input.conversationId,
		});
		try {
			return await follow(client, {
				...input,
				workspaceId,
				turnId: input.runId,
			});
		} finally {
			client.close();
		}
	}

	return { turn, transcript, openTurn, resume };
}

const OLDER_PAGE_CONTEXT = "\n\nPage the person is looking at (untrusted";

async function readOlderTranscript(
	deps: Pick<QuickChatHomeDeps, "readOlderMessages">,
	widgetConversationId: string,
): Promise<QuickChatMessage[]> {
	const messages = await deps.readOlderMessages(
		olderConversationId(widgetConversationId),
	);
	return messages.flatMap((message): QuickChatMessage[] => {
		// Older messages carry the page they were asked from below the text.
		const content = message.content.split(OLDER_PAGE_CONTEXT)[0]!.trim();
		if (!content) return [];
		if (message.role === "user") return [{ role: "user", content }];
		return message.role === "assistant" &&
			message.metadata?.homeNarration === undefined
			? [{ role: "assistant", content }]
			: [];
	});
}
