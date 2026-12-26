import { workHref, type WorkHomeSearch } from "@/lib/work-home-search";

/**
 * The Work list a person last looked at, so a request page can lead back to
 * the same tab and filters. `index` is that list's router history index: when
 * the request was opened straight from it, the back control steps back in
 * history, which also restores the list's scroll position.
 */
let lastQueue: { search: WorkHomeSearch; index: number | undefined } | null =
	null;

function historyIndex(): number | undefined {
	const state: unknown = window.history.state;
	if (!state || typeof state !== "object" || !("__TSR_index" in state))
		return undefined;
	return typeof state.__TSR_index === "number" ? state.__TSR_index : undefined;
}

export function rememberWorkQueue(search: WorkHomeSearch): void {
	// An opened approval shares the list's route but is not a list to return to.
	if (search.proposal || search.approval) return;
	lastQueue = { search, index: historyIndex() };
}

export function workQueueReturn(): {
	href: string;
	label: string;
	index: number | undefined;
} {
	const search = lastQueue?.search ?? { tab: "needs-you" };
	return {
		href: workHref(search),
		label: search.tab === "needs-you" || !search.tab ? "Needs you" : "Work",
		index: lastQueue?.index,
	};
}

/** True when the entry right before this one is the remembered Work list. */
export function openedFromQueue(queueIndex: number | undefined): boolean {
	const index = historyIndex();
	return (
		queueIndex !== undefined && index !== undefined && index === queueIndex + 1
	);
}
