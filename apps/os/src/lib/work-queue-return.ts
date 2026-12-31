import { germanCopy } from "@/shared/os-copy-de";
import {
	workHref,
	type WorkHomeSearch,
	type WorkTab,
} from "@/lib/work-home-search";

const WORK_TAB_LABELS: Record<WorkTab, string> = {
	get insights() {
		return germanCopy("Insights", "Einblicke");
	},
	get overview() {
		return germanCopy("Overview", "Übersicht");
	},
	get updates() {
		return germanCopy("Updates", "Aktualisierungen");
	},
	get "needs-you"() {
		return germanCopy("Needs you", "Wartet auf dich");
	},
	get "in-progress"() {
		return germanCopy("In progress", "In Bearbeitung");
	},
	get planned() {
		return germanCopy("Planned", "Geplant");
	},
	get done() {
		return germanCopy("Done", "Erledigt");
	},
};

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

export function workQueueReturn(fallbackTab: WorkTab = "needs-you"): {
	href: string;
	label: string;
	index: number | undefined;
} {
	const search = lastQueue?.search ?? { tab: fallbackTab };
	return {
		href: workHref(search),
		label: WORK_TAB_LABELS[search.tab ?? fallbackTab],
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
