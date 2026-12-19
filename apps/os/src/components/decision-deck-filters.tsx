import { cardSourceOptions } from "@/lib/card-source-filter";
import type { DeckBandFilter } from "@/components/deck-priority-bands";
import { Button } from "@/components/kumo/button";
import { decisionText } from "@/shared/os-copy-decisions";
import type { DecisionDeckConfig } from "@tedix/api-contract/schemas/os-decision-deck";
import { DecisionDeckToolbar } from "./decision-deck-toolbar";
import { DeckReminders } from "./decision-deck-reminders";
import type { DecisionDeck } from "./use-decision-deck";

export function DecisionDeckFilters({
	deck,
	config,
	settledIds,
	onBandChange,
	onOpen,
}: {
	deck: DecisionDeck;
	config: DecisionDeckConfig;
	settledIds: DecisionDeck["optimisticIds"];
	onBandChange: (value: DeckBandFilter) => void;
	onOpen: (cardId: string) => void;
}) {
	const {
		mode,
		kind,
		source,
		project,
		urgency,
		search,
		setMode,
		setKind,
		setSource,
		setProject,
		setUrgency,
		setSearch,
		setIndex,
		clearFocusCard,
		decisions,
		rows,
		projectLabel,
		factories,
		matchesOtherFilters,
		band,
		now,
		timeZone,
		filtered,
	} = deck;
	return (
		<>
			<DecisionDeckToolbar
				config={config}
				mode={mode}
				kind={kind}
				source={source}
				project={project}
				urgency={urgency}
				search={search}
				setMode={setMode}
				setKind={setKind}
				setSource={setSource}
				setProject={setProject}
				setUrgency={setUrgency}
				setSearch={setSearch}
				setIndex={setIndex}
				projects={["all", ...new Set(rows.map((row) => row.project))].map(
					(value) => ({
						value,
						label:
							value === "all"
								? decisionText("All projects")
								: (projectLabel(value) ?? decisionText("Project unavailable")),
					}),
				)}
				projectName={
					projectLabel(project) ?? decisionText("Project unavailable")
				}
				sources={
					mode === "decide"
						? cardSourceOptions(factories.sources, factories.workspaceName)
						: []
				}
				priority={
					mode === "decide" && !decisions.pending && rows.length > 0
						? {
								rows: rows
									.filter(
										(row) =>
											matchesOtherFilters(row) && !settledIds.includes(row.id),
									)
									.map(({ id, label, priority }) => ({
										id,
										label,
										priority,
									})),
								band,
								now,
								timeZone,
							}
						: undefined
				}
				onBandChange={onBandChange}
				onOpen={onOpen}
			/>
			{mode === "decide" && (
				<DeckReminders reminders={decisions.reminders} now={now} />
			)}
			{search.trim() && mode !== "history" && !filtered.length && (
				<Button
					variant="ghost"
					onClick={() => {
						clearFocusCard();
						setMode("history");
						setIndex(0);
					}}
				>
					{decisionText("Search decision history")}
				</Button>
			)}
		</>
	);
}
