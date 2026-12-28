/**
 * What a guest link may see of one chat, and the messages a guest sent that
 * wait for the person who shared it. Every read checks the chat again, so a
 * chat that reads a personal account, is archived or leaves its sharer's
 * reach stops showing at once.
 */

import {
	GUEST_CHAT_PENDING_MAX,
	type GuestChatMessage,
	type GuestChatRefusal,
	type GuestChatRequest,
} from "@tedix/api-contract/schemas/os-guest-chat";
import type { WorkspaceGuestChatRead } from "@tedix/db/queries/durable-sqlite/workspace-runtime-rpc";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import { workspaceSessionAccess } from "./session-access";
import type { WireEvent } from "./wire-events";
import { parentChatOf, personalReadIn } from "./workspace-side-chat";

/** Newest events a guest's page is built from. */
const GUEST_EVENT_LIMIT = 500;

interface Host {
	readonly env: WorkspaceEnv;
	readonly store: WorkspaceStorage;
	readonly events: Pick<SqlEventLedger, "history">;
}

export type GuestChatRead = WorkspaceGuestChatRead;

const requestsKey = (conversationId: string) => `guest-chat:${conversationId}`;

/** Why `userId` cannot share this chat with a guest; null when they can. */
export async function guestChatRefusal(
	host: Host,
	scope: WorkspaceScope,
	conversationId: string,
	userId: string,
	write: boolean,
): Promise<GuestChatRefusal | null> {
	const access = await workspaceSessionAccess(
		host.env,
		{ scope, actorId: userId, actorKind: "user", scopes: null },
		write,
	);
	if (access !== "allowed") return "no_access";
	const [chat] = host.store.exec<{ archived_at: string | null }>(
		"SELECT archived_at FROM conversations WHERE id = ?",
		conversationId,
	);
	if (!chat) return "gone";
	if (chat.archived_at !== null) return "archived";
	if (personalReadIn(host, conversationId)) return "personal_account";
	// A side chat reads its parent, so the parent's personal reads count too.
	const parent = await parentChatOf(host, scope, conversationId, userId);
	return parent?.personalRead ? "personal_account" : null;
}

/** The conversation as a guest reads it: what was said and which steps ran. */
export function guestChatMessages(
	events: readonly WireEvent[],
): GuestChatMessage[] {
	const messages = new Map<string, GuestChatMessage>();
	const add = (id: string, role: GuestChatMessage["role"], text: string) => {
		if (text.trim()) messages.set(id, { id, role, text });
	};
	for (const event of events) {
		if (event.type === "turn.started") {
			// Turns the workspace started itself are not something a person said.
			if (
				event.runReport ||
				event.commandReport ||
				event.checkoutContinuation ||
				event.backgroundTask ||
				event.resumedWork ||
				event.handedFrom
			)
				continue;
			add(`u:${event.turnId}`, "user", event.displayText ?? event.text);
		} else if (event.type === "message.read") {
			add(`q:${event.messageId}`, "user", event.displayText ?? event.text);
		} else if (event.type === "assistant.delta") {
			const id = `a:${event.messageId}`;
			add(id, "assistant", (messages.get(id)?.text ?? "") + event.text);
		} else if (event.type === "assistant.done") {
			add(`a:${event.messageId}`, "assistant", event.text);
		} else if (event.type === "step.started") {
			add(`s:${event.turnId}:${event.stepId}`, "step", event.label);
		}
	}
	return [...messages.values()];
}

export async function readGuestChat(
	host: Host,
	scope: WorkspaceScope,
	conversationId: string,
	sharerId: string,
): Promise<GuestChatRead> {
	const refusal = await guestChatRefusal(
		host,
		scope,
		conversationId,
		sharerId,
		false,
	);
	if (refusal) return { refusal };
	const [chat] = host.store.exec<{ title: string | null }>(
		"SELECT title FROM conversations WHERE id = ?",
		conversationId,
	);
	const running = host.store.exec(
		"SELECT 1 FROM turns WHERE conversation_id = ? AND status = 'running' LIMIT 1",
		conversationId,
	);
	return {
		refusal: null,
		title: chat?.title ?? "Chat",
		messages: guestChatMessages(
			host.events.history(conversationId, null, GUEST_EVENT_LIMIT),
		),
		working: running.length > 0,
		pending: guestChatRequests(host, conversationId),
	};
}

export function guestChatRequests(
	host: Pick<Host, "store">,
	conversationId: string,
): GuestChatRequest[] {
	return host.store.get<GuestChatRequest[]>(requestsKey(conversationId)) ?? [];
}

/** Holds a guest's message. Nothing runs until the sharer sends it. */
export async function submitGuestChatMessage(
	host: Host,
	scope: WorkspaceScope,
	conversationId: string,
	sharerId: string,
	text: string,
): Promise<"held" | "full" | GuestChatRefusal> {
	const refusal = await guestChatRefusal(
		host,
		scope,
		conversationId,
		sharerId,
		false,
	);
	if (refusal) return refusal;
	// Read after the checks: no other message can slip in before the write.
	const waiting = guestChatRequests(host, conversationId);
	if (waiting.length >= GUEST_CHAT_PENDING_MAX) return "full";
	host.store.put(requestsKey(conversationId), [
		...waiting,
		{ id: crypto.randomUUID(), text, at: new Date().toISOString() },
	]);
	return "held";
}

/** Removes one waiting message, so two decisions can never both send it. */
export function takeGuestChatRequest(
	host: Pick<Host, "store">,
	conversationId: string,
	requestId: string,
): GuestChatRequest | null {
	const waiting = guestChatRequests(host, conversationId);
	const taken = waiting.find((request) => request.id === requestId);
	if (!taken) return null;
	host.store.put(
		requestsKey(conversationId),
		waiting.filter((request) => request !== taken),
	);
	return taken;
}

export function clearGuestChatRequests(
	host: Pick<Host, "store">,
	conversationId: string,
): void {
	host.store.delete(requestsKey(conversationId));
}
