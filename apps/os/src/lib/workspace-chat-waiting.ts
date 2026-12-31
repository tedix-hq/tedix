import { draftAccount, WAITING_CHAT_SENDS } from "./chat-draft-storage";
import type { WorkspaceChatClientMessage } from "./workspace-chat-protocol";

type SendTurn = Extract<WorkspaceChatClientMessage, { type: "send_turn" }>;
type Waiting = { at: number } & (
	| { message: SendTurn }
	/** Still behind another message, so it never got a frame of its own. */
	| { queued: { conversationId: string | null; text: string } }
);

/**
 * After this long a message is no longer sent by itself: it goes back into the
 * message box, because what it asks for may be out of date.
 */
const SEND_WITHIN_MS = 24 * 60 * 60 * 1000;

/**
 * Messages the person sent that the workspace has not confirmed. They outlive
 * a closed tab. Sending one again is safe: the workspace knows its turn id.
 */
const accountPrefix = () => {
	const account = draftAccount();
	return account
		? `${WAITING_CHAT_SENDS}${encodeURIComponent(account)}.`
		: null;
};

function keep(workspaceId: string, id: string, waiting: Waiting) {
	try {
		const prefix = accountPrefix();
		if (prefix)
			localStorage.setItem(
				`${prefix}${workspaceId}.${id}`,
				JSON.stringify(waiting),
			);
	} catch {
		// Sending is the main path; this copy is the safety net.
	}
}

export const keepWaitingSend = (workspaceId: string, message: SendTurn) =>
	keep(workspaceId, message.clientTurnId, { at: Date.now(), message });

export const keepQueuedSend = (
	workspaceId: string,
	id: string,
	queued: { conversationId: string | null; text: string },
) => keep(workspaceId, id, { at: Date.now(), queued });

export function forgetWaitingSend(workspaceId: string, id: string) {
	try {
		const prefix = accountPrefix();
		if (prefix) localStorage.removeItem(`${prefix}${workspaceId}.${id}`);
	} catch {
		// Without storage there is no copy to remove.
	}
}

function read(workspaceId: string): (Waiting & { name: string })[] {
	const prefix = accountPrefix();
	if (!prefix) return [];
	return Object.keys(localStorage)
		.filter((name) => name.startsWith(`${prefix}${workspaceId}.`))
		.flatMap((name) => {
			try {
				const waiting = JSON.parse(localStorage.getItem(name)!) as Waiting;
				return [{ ...waiting, name }];
			} catch {
				localStorage.removeItem(name);
				return [];
			}
		})
		.sort((a, b) => a.at - b.at);
}

const isDue = (waiting: Waiting) => Date.now() - waiting.at < SEND_WITHIN_MS;

/** What an earlier page left to send in this workspace, oldest first. */
export function waitingSends(
	workspaceId: string,
): { at: number; message: SendTurn }[] {
	try {
		return read(workspaceId).flatMap((waiting) =>
			"message" in waiting && isDue(waiting)
				? [{ at: waiting.at, message: waiting.message }]
				: [],
		);
	} catch {
		return [];
	}
}

/** Text that belongs back in this chat's message box; it is handed out once. */
export function takeWaitingText(
	workspaceId: string,
	conversationId: string | null,
): string {
	return read(workspaceId)
		.flatMap((waiting) => {
			if ("message" in waiting && isDue(waiting)) return [];
			const { conversationId: chat, text } =
				"message" in waiting ? waiting.message : waiting.queued;
			if (chat !== conversationId) return [];
			localStorage.removeItem(waiting.name);
			return [text];
		})
		.join("\n\n");
}

let started = false;
/** Send what an earlier page left, without the person opening each workspace. */
export function sendWaitingChats() {
	if (started) return;
	started = true;
	let workspaces: Set<string>;
	try {
		const prefix = accountPrefix();
		if (!prefix) return;
		workspaces = new Set(
			Object.keys(localStorage)
				.filter((name) => name.startsWith(prefix))
				.map((name) => name.slice(prefix.length, name.lastIndexOf("."))),
		);
	} catch {
		return;
	}
	const due = [...workspaces].filter((id) => waitingSends(id).length);
	if (!due.length) return;
	void import("./workspace-chat-client").then(
		({ createWorkspaceChatClient }) => {
			// A closed client stays until its messages are confirmed.
			for (const workspaceId of due)
				createWorkspaceChatClient({
					workspaceId,
					conversationId: null,
				}).close();
		},
		() => {
			started = false;
		},
	);
}
