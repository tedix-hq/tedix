/**
 * A chat in its own window in Tedix for Mac, Windows and Linux. The app marks
 * its user agent and lets this page open `/chat?…&popout=1` as a window. The
 * page keeps the window's handle, so closing the window returns the chat.
 */

import { useSyncExternalStore } from "react";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";

export const DESKTOP_POP_OUT_MARK = "TedixPopOut/1";
const WINDOW_NAME = "tedix-pop-out";
const CLOSED_CHECK_MS = 500;

const windows = new Map<string, Window>();
const listeners = new Set<() => void>();
let watching: ReturnType<typeof setInterval> | undefined;

function changed() {
	for (const listener of listeners) listener();
}

function watch() {
	watching ??= setInterval(() => {
		for (const [chat, opened] of windows)
			if (opened.closed) {
				windows.delete(chat);
				changed();
			}
		if (!windows.size) {
			clearInterval(watching);
			watching = undefined;
		}
	}, CLOSED_CHECK_MS);
}

/** True in a window the app opened for one chat. */
export function isPoppedOutWindow(): boolean {
	return typeof window !== "undefined" && window.name.startsWith(WINDOW_NAME);
}

export function canPopOutChat(): boolean {
	return (
		typeof navigator !== "undefined" &&
		navigator.userAgent.includes(DESKTOP_POP_OUT_MARK) &&
		!isPoppedOutWindow()
	);
}

export function popOutChat(workspaceId: string, conversationId: string): void {
	const chat = tediChatConversationId(workspaceId, conversationId);
	const opened = window.open(
		`/chat?conversation=${encodeURIComponent(chat)}&popout=1`,
		`${WINDOW_NAME}:${chat}`,
	);
	if (!opened) return;
	windows.set(chat, opened);
	watch();
	changed();
}

/** Closes the chat's window, which shows the chat here again. */
export function bringChatBack(chat: string): void {
	windows.get(chat)?.close();
	windows.delete(chat);
	changed();
}

/** Whether this window gave the chat its own window. */
export function useChatPoppedOut(chat: string | null): boolean {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => chat !== null && windows.has(chat),
		() => false,
	);
}
