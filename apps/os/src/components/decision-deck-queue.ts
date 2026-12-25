import {
	ALL_CARD_SOURCES,
	matchesCardSource,
	type CardOrigin,
} from "@/lib/card-source-filter";
import type { DeckBandFilter } from "./deck-priority-bands";
import type { projectDecisionDeck } from "./decision-deck-projection";

type Projection = ReturnType<typeof projectDecisionDeck>;
type FilterRow = {
	origin?: CardOrigin;
	askKind: string;
	draftedNotSent: boolean;
	project: string;
	urgency: string;
	label: string;
	priority?: { band: string };
};

export function filterDecisionDeckQueue({
	projectedRows,
	compare,
	mode,
	filters: { band, kind, source, project, urgency, search },
	pinned,
	optimisticIds,
	skipped,
}: {
	projectedRows: Projection["rows"];
	compare: Projection["compare"];
	mode: string;
	filters: {
		band: DeckBandFilter;
		kind: string;
		source: string;
		project: string;
		urgency: string;
		search: string;
	};
	pinned: Map<string, number> | null;
	optimisticIds: readonly string[];
	skipped: readonly string[];
}) {
	// Every filter but the band: the band header counts these.
	const matchesOtherFilters = (row: FilterRow) =>
		(kind === "all" ||
			(kind === "drafted_not_sent"
				? row.draftedNotSent
				: row.askKind === kind)) &&
		(mode !== "decide" || matchesCardSource(source, row.origin ?? null)) &&
		(project === "all" || row.project === project) &&
		(urgency === "all" || row.urgency === urgency) &&
		row.label.toLowerCase().includes(search.toLowerCase());
	const matchesFilters = (row: FilterRow) =>
		(mode !== "decide" || band === "all" || row.priority?.band === band) &&
		matchesOtherFilters(row);

	const sorted = projectedRows.toSorted(compare);
	// Proposals that only miss details are one group, apart from real decisions.
	const isDetailsOnly = (row: Projection["rows"][number]) =>
		mode === "decide" && row.missingDetails !== null;
	const rows = sorted.filter((row) => !isDetailsOnly(row));
	const detailsOnly = sorted.filter(
		(row) =>
			isDetailsOnly(row) &&
			matchesFilters(row) &&
			!optimisticIds.includes(row.id),
	);
	if (mode === "decide" && pinned) {
		for (const row of rows)
			if (!pinned.has(row.id)) pinned.set(row.id, pinned.size);
		rows.sort((a, b) => pinned.get(a.id)! - pinned.get(b.id)!);
	}
	const filtered = rows.filter(
		(row) =>
			matchesFilters(row) &&
			!optimisticIds.includes(row.id) &&
			(mode !== "practice" || !skipped.includes(row.id)),
	);
	const available =
		mode === "practice"
			? rows.filter((row) => !skipped.includes(row.id))
			: rows;
	const remaining = available.filter(
		(row) => !optimisticIds.includes(row.id),
	).length;
	const filtersActive =
		band !== "all" ||
		kind !== "all" ||
		source !== ALL_CARD_SOURCES ||
		project !== "all" ||
		urgency !== "all" ||
		search !== "";

	return {
		rows,
		detailsOnly,
		available,
		filtered,
		remaining,
		filtersActive,
		matchesFilters,
		matchesOtherFilters,
	};
}
