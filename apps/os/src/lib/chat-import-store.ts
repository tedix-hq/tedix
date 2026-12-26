/**
 * The import of several conversations lives here, not in the import window, so
 * it carries on while the person uses other pages. It ends with the tab.
 */
import { useSyncExternalStore } from "react";
import type {
	ChatImportBatch,
	ChatImportOutcome,
} from "@/components/chat-import-batch";
import type { ChatExportRow } from "./chat-export-reader";
import { formatCount } from "./format";

type ChatImportState = {
	/** The export the person chose, kept so more can be imported from it. */
	chatExport: { file: Blob; rows: ChatExportRow[] } | null;
	picked: ReadonlySet<number>;
	/** Every conversation handled since the file was chosen, by its place in it. */
	done: ReadonlyMap<number, ChatImportOutcome>;
	batch: ChatImportBatch | null;
	/** The import window was asked for, perhaps before it was there. */
	show: boolean;
};

const EMPTY: ChatImportState = {
	chatExport: null,
	picked: new Set(),
	done: new Map(),
	batch: null,
	show: false,
};

let state = EMPTY;
const listeners = new Set<() => void>();

/** The browser asks before it closes or reloads a tab that is importing. */
function warnBeforeLeaving(event: BeforeUnloadEvent) {
	event.preventDefault();
}

export function getChatImport() {
	return state;
}

export function setChatImport(patch: Partial<ChatImportState>) {
	const wasRunning = state.batch?.running === true;
	state = { ...state, ...patch };
	const running = state.batch?.running === true;
	if (running !== wasRunning)
		window[running ? "addEventListener" : "removeEventListener"](
			"beforeunload",
			warnBeforeLeaving,
		);
	for (const listener of listeners) listener();
}

/** Opens the import window of the chat page, as soon as there is one. */
export function openChatImport() {
	setChatImport({ show: true });
}

/** Forgets the file and its results; a running import saves nothing further. */
export function resetChatImport() {
	setChatImport(EMPTY);
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => void listeners.delete(listener);
}

export function useChatImport() {
	return useSyncExternalStore(subscribe, getChatImport, getChatImport);
}

export function conversationCount(count: number) {
	return `${formatCount(count)} ${count === 1 ? "conversation" : "conversations"}`;
}

export function chatImportTally({ rows, outcomes }: ChatImportBatch) {
	const tally = { imported: 0, existing: 0, updated: 0, failed: 0 };
	for (const { status } of outcomes.values()) tally[status]++;
	return { ...tally, notStarted: rows.length - outcomes.size };
}
