import { useSyncExternalStore } from "react";

/** A choice kept in this browser. The first value is the default. */
function browserSetting<T extends string>(
	key: string,
	values: readonly [T, ...T[]],
) {
	const listeners = new Set<() => void>();
	// Used when the browser keeps no storage.
	let unsaved = values[0];
	const read = (): T => {
		try {
			const stored = localStorage.getItem(key);
			return values.find((value) => value === stored) ?? values[0];
		} catch {
			return unsaved;
		}
	};
	const subscribe = (listener: () => void) => {
		listeners.add(listener);
		window.addEventListener("storage", listener);
		return () => {
			listeners.delete(listener);
			window.removeEventListener("storage", listener);
		};
	};
	return {
		use: () => useSyncExternalStore(subscribe, read),
		set: (next: T) => {
			unsaved = next;
			try {
				localStorage.setItem(key, next);
			} catch {}
			for (const listener of listeners) listener();
		},
	};
}

/** What Enter does while the agent works; Cmd or Ctrl+Enter does the other. */
export type FollowUpBehavior = "steer" | "queue";
export const followUpSetting = browserSetting<FollowUpBehavior>(
	"tedix-os:chat-enter-while-working",
	["steer", "queue"],
);
/** Whether Markdown is formatted in the message box as it is typed. */
export const composerFormattingSetting = browserSetting(
	"tedix-composer-formatting",
	["on", "off"],
);
/** Whether finished replies leave out their steps. */
export const finishedStepsSetting = browserSetting(
	"tedix-chat-finished-steps",
	["shown", "hidden"],
);
export const readingWidthSetting = browserSetting("tedix-chat-reading-width", [
	"standard",
	"wide",
]);
