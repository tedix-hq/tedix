/**
 * What Enter does while the agent works: send into the running turn, or wait
 * for the next one. Kept in this browser; Cmd/Ctrl+Enter does the other.
 */
import { useSyncExternalStore } from "react";

export type FollowUpBehavior = "steer" | "queue";

const KEY = "tedix-os:chat-enter-while-working";
const listeners = new Set<() => void>();
// Used when the browser keeps no storage.
let unsaved: FollowUpBehavior = "steer";

export function followUpBehavior(): FollowUpBehavior {
	try {
		return localStorage.getItem(KEY) === "queue" ? "queue" : "steer";
	} catch {
		return unsaved;
	}
}

export function setFollowUpBehavior(next: FollowUpBehavior) {
	unsaved = next;
	try {
		localStorage.setItem(KEY, next);
	} catch {}
	for (const listener of listeners) listener();
}

export function useFollowUpBehavior() {
	return useSyncExternalStore((listener) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	}, followUpBehavior);
}
