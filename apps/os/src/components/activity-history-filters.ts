import type {
	HistoryEntry,
	HistoryFilter,
} from "@/components/activity-history-entry";
import { germanCopy } from "@/shared/os-copy-de";

export function historyFilters(): readonly {
	value: HistoryFilter;
	label: string;
}[] {
	return [
		{ value: "all", label: germanCopy("All", "Alle") },
		{ value: "approvals", label: germanCopy("Approvals", "Genehmigungen") },
		{ value: "actions", label: germanCopy("Actions", "Aktionen") },
		{ value: "automatic", label: germanCopy("Automatic", "Automatisch") },
	];
}

export const EMPTY_COPY: Record<
	HistoryFilter,
	{ title: string; body: string }
> = {
	all: {
		get title() {
			return germanCopy("No activity yet", "Noch keine Aktivitäten");
		},
		get body() {
			return germanCopy(
				"Recent approval decisions and recorded app tool calls appear here.",
				"Hier erscheinen die letzten Entscheidungen und protokollierten App-Aktionen.",
			);
		},
	},
	approvals: {
		get title() {
			return germanCopy("No decisions yet", "Noch keine Entscheidungen");
		},
		get body() {
			return germanCopy(
				"Requests you or a teammate approved, rejected or let expire appear here.",
				"Hier erscheinen Anfragen, die du oder dein Team genehmigt, abgelehnt oder ablaufen lassen habt.",
			);
		},
	},
	actions: {
		get title() {
			return germanCopy(
				"No actions recorded",
				"Keine protokollierten Aktionen",
			);
		},
		get body() {
			return germanCopy(
				"Tool calls agents make in your apps appear here once they run.",
				"Hier erscheinen Aktionen, die Agenten in deinen Apps ausgeführt haben.",
			);
		},
	},
	automatic: {
		get title() {
			return germanCopy(
				"No automatic approvals yet",
				"Noch keine automatischen Genehmigungen",
			);
		},
		get body() {
			return germanCopy(
				"Actions approved automatically appear here.",
				"Hier erscheinen automatisch genehmigte Aktionen.",
			);
		},
	},
};

export function filterHistory(
	entries: readonly HistoryEntry[],
	filter: HistoryFilter,
): HistoryEntry[] {
	return entries
		.filter((entry) => filter === "all" || entry.filter === filter)
		.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
