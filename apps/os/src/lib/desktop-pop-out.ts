/**
 * A chat in its own window in Tedix for Mac, Windows and Linux. The app marks
 * its user agent and lets this page open `/chat?…&popout=1` as a window. The
 * page keeps the window's handle, so closing the window returns the chat.
 */

import { useSyncExternalStore } from "react";
import { holdReload } from "@/lib/background-reload";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";

export const DESKTOP_POP_OUT_MARK = "TedixPopOut/1";
const BRING_BACK_MARK = "TedixBringBack/1";
/** The same words in the main window and in the chat's own window. */
export const BRING_BACK_LABEL = "Bring back to the main window";
const WINDOW_NAME = "tedix-pop-out";
/** The name says the app can bring the chat back: the app's marks in the user
 * agent never reach a window that a page opens. */
const RETURNING_NAME = `${WINDOW_NAME}-returns`;
const CLOSED_CHECK_MS = 500;

const windows = new Map<string, Window>();
const listeners = new Set<() => void>();
// A reloaded page no longer knows its chat windows, or when they close.
holdReload(() => windows.size > 0);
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

/**
 * The app window that opened this chat's window, when this is one. It keeps
 * the same unsent text, so the text is there when the chat returns.
 */
export function popOutOpener(): Window | null {
	const opener = isPoppedOutWindow() ? (window.opener as Window | null) : null;
	return opener && !opener.closed ? opener : null;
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
		`${navigator.userAgent.includes(BRING_BACK_MARK) ? RETURNING_NAME : WINDOW_NAME}:${chat}`,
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

/** Whether this is a chat's own window in an app that can return it. */
export function canReturnChat(): boolean {
	return isPoppedOutWindow() && window.name.startsWith(RETURNING_NAME);
}

/**
 * From the chat's own window: the app shows the chat in the main window, also
 * when that one is closed, and this window goes away.
 */
export function returnChat(workspaceId: string, conversationId: string): void {
	const chat = tediChatConversationId(workspaceId, conversationId);
	window.open(`/chat?conversation=${encodeURIComponent(chat)}&popout=back`);
	window.close();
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
