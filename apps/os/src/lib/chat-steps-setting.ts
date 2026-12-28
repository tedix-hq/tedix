import { useSyncExternalStore } from "react";

/** Whether this browser leaves the steps out of replies that are finished. */
const KEY = "tedix-chat-finished-steps";
const listeners = new Set<() => void>();
const read = () => localStorage.getItem(KEY) === "hidden";
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	window.addEventListener("storage", listener);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", listener);
	};
};

export function setHideFinishedSteps(hide: boolean) {
	if (hide) localStorage.setItem(KEY, "hidden");
	else localStorage.removeItem(KEY);
	for (const listener of listeners) listener();
}

export function useHideFinishedSteps() {
	return useSyncExternalStore(subscribe, read);
}
