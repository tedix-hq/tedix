import { useSyncExternalStore } from "react";

/** Whether this browser formats Markdown in the message box as it is typed. */
const KEY = "tedix-composer-formatting";
const listeners = new Set<() => void>();
const read = () => localStorage.getItem(KEY) !== "off";
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	window.addEventListener("storage", listener);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", listener);
	};
};

export function setComposerFormatting(on: boolean) {
	if (on) localStorage.removeItem(KEY);
	else localStorage.setItem(KEY, "off");
	for (const listener of listeners) listener();
}

export function useComposerFormatting() {
	return useSyncExternalStore(subscribe, read);
}
