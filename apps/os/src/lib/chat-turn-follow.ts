/** Waits for one turn of a workspace chat and reads its answer as text. */
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { tediChatConversationId } from "./chat-tedi-conversations";
import { approvalLine } from "./workspace-chat-approval-groups";
import { refusedForCredits } from "./credit-stop-guidance";
import { sanitizeUntrustedText } from "./untrusted-text";
import { pendingApproval } from "./workspace-chat-selectors";
import type {
	WorkspaceChatClient,
	WorkspaceChatSnapshot,
} from "./workspace-chat-client";
import type { ChatTurn } from "./workspace-chat-state";

const TURN_TIMEOUT_MS = 180_000;
export const CHAT_OPEN_TIMEOUT_MS = 20_000;

/** The wait ended first; the chat itself goes on. */
export class ChatWaitTimeoutError extends Error {
	override readonly name = "ChatWaitTimeoutError";
}

class QuickChatHomeTurnError extends Error {
	readonly code = "home_turn_failed";
	override readonly name = "QuickChatHomeTurnError";
}

export function chatLink(label: string, conversationId: string): string {
	return `[${label}](/chat?conversation=${encodeURIComponent(conversationId)})`;
}

export function isWorking(turn: ChatTurn): boolean {
	return turn.status === "running" || turn.status === "retrying";
}

/** Waits for a person: the quick chat has no cards, so Chat shows them. */
export function isWaiting(turn: ChatTurn): boolean {
	return turn.status === "waiting" || pendingApproval(turn) !== null;
}

export function hasCards(turn: ChatTurn): boolean {
	return Boolean(
		turn.connectionRequests?.length ||
		turn.connectionProposals?.length ||
		turn.moveProposals?.length ||
		turn.appDrafts?.length ||
		turn.tediApprovals?.length ||
		turn.views?.length,
	);
}

/** The reply as the quick chat shows it, or null when there is nothing to show. */
export function turnAnswer(turn: ChatTurn, chatId: string): string | null {
	// Chat has the ways on: the person's own plan, and who can add credits.
	if (refusedForCredits(turn))
		return `There aren’t enough Tedix credits left for this reply. ${chatLink("Open it in Chat", chatId)} to see what you can do.`;
	const reply = turn.reply.trim();
	const approval = pendingApproval(turn);
	let title = turn.tediApprovals?.[0]?.description;
	if (approval) {
		title = approval.staged ? approval.title : approvalLine(approval);
		if (approval.title === "Creating a new output") {
			const kind = asRecord(asRecord(approval.input)?.content)?.kind;
			if (kind === "document" || kind === "sheet" || kind === "presentation")
				title = title.replace("new output", `new ${kind}`);
		}
	}
	const subject =
		title &&
		sanitizeUntrustedText(title).replace(/\s+/g, " ").trim().replace(/`/g, "’");
	const link = isWaiting(turn)
		? `Waiting for your approval${subject ? `: \`${subject}\`` : ""}. ${chatLink("Open it in Chat", chatId)} to review it.`
		: hasCards(turn)
			? chatLink("Open this in Chat", chatId)
			: null;
	// Without the card, the answer is typed; the choices say what fits.
	const question = turn.question
		? [
				turn.question.text,
				...turn.question.choices.map((choice) => `- ${choice}`),
			].join("\n")
		: null;
	return [reply, question, link].filter(Boolean).join("\n\n") || null;
}

/** Resolves with the first value `pick` returns; the caller closes the client. */
export function untilChat<T>(
	client: WorkspaceChatClient,
	pick: (snapshot: WorkspaceChatSnapshot) => T | undefined,
	timeoutMs: number,
	timeoutMessage: string,
	signal?: AbortSignal,
): Promise<T> {
	return new Promise((resolve, reject) => {
		let unsubscribe = () => {};
		const finish = (settle: () => void) => {
			clearTimeout(timer);
			unsubscribe();
			signal?.removeEventListener("abort", abort);
			settle();
		};
		const abort = () =>
			finish(() => reject(new DOMException("Aborted", "AbortError")));
		const check = () => {
			try {
				const snapshot = client.getSnapshot();
				if (snapshot.connection.phase === "unavailable")
					throw new Error("Chat is not available here.");
				const value = pick(snapshot);
				if (value !== undefined) finish(() => resolve(value));
			} catch (error) {
				finish(() => reject(error));
			}
		};
		const timer = setTimeout(
			() => finish(() => reject(new ChatWaitTimeoutError(timeoutMessage))),
			timeoutMs,
		);
		if (signal?.aborted) return abort();
		signal?.addEventListener("abort", abort, { once: true });
		unsubscribe = client.subscribe(check);
		check();
	});
}

/** Follows one turn to its end, handing over reply text as it arrives. */
export async function followChatTurn(
	client: WorkspaceChatClient,
	input: {
		workspaceId: string;
		conversationId: string;
		turnId: string;
		signal?: AbortSignal;
		onDelta?: (text: string) => void;
		timeoutMs?: number;
	},
): Promise<{ text: string }> {
	const chatId = tediChatConversationId(
		input.workspaceId,
		input.conversationId,
	);
	let shown = "";
	const turnOf = (snapshot: WorkspaceChatSnapshot) =>
		snapshot.state.turns.find(
			(turn) =>
				turn.turnId === input.turnId ||
				// Sent while another reply was being written: that reply answers it.
				turn.added?.some((message) => message.messageId === input.turnId),
		);
	try {
		return await untilChat(
			client,
			(snapshot) => {
				const { lastError } = snapshot.state;
				if (lastError?.clientTurnId === input.turnId)
					throw new QuickChatHomeTurnError(lastError.message);
				const turn = turnOf(snapshot);
				if (!turn) return undefined;
				// A restarted reply is replaced as a whole by the final text.
				if (turn.reply.startsWith(shown) && turn.reply !== shown) {
					input.onDelta?.(turn.reply.slice(shown.length));
					shown = turn.reply;
				}
				if (isWorking(turn) && !isWaiting(turn)) return undefined;
				if (turn.status === "error" || turn.status === "cancelled")
					throw new QuickChatHomeTurnError(
						(turn.errorKind && turn.error) ||
							"The agent could not answer this message.",
					);
				const text = turnAnswer(turn, chatId);
				if (!text)
					throw new QuickChatHomeTurnError(
						"The agent finished without an answer.",
					);
				return { text };
			},
			input.timeoutMs ?? TURN_TIMEOUT_MS,
			"The agent is still working. Open Chat to follow this reply.",
			input.signal,
		);
	} catch (error) {
		if (input.signal?.aborted)
			client.cancelTurn(turnOf(client.getSnapshot())?.turnId ?? input.turnId);
		throw error;
	}
}
