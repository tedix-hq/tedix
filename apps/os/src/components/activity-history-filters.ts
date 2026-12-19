import type {
	HistoryEntry,
	HistoryFilter,
} from "@/components/activity-history-entry";

export const HISTORY_FILTERS: readonly {
	value: HistoryFilter;
	label: string;
}[] = [
	{ value: "all", label: "All" },
	{ value: "approvals", label: "Approvals" },
	{ value: "actions", label: "Actions" },
	{ value: "automatic", label: "Automatic" },
];

export const EMPTY_COPY: Record<
	HistoryFilter,
	{ title: string; body: string }
> = {
	all: {
		title: "No activity yet",
		body: "Recent approval decisions and recorded app tool calls appear here.",
	},
	approvals: {
		title: "No decisions yet",
		body: "Requests you or a teammate approved, rejected or let expire appear here.",
	},
	actions: {
		title: "No actions recorded",
		body: "Tool calls agents make in your apps appear here once they run.",
	},
	automatic: {
		title: "No automatic approvals yet",
		body: "Actions approved automatically appear here.",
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
