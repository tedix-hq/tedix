import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import {
	DecisionContextToolbar,
	DecisionFilterChip,
} from "./decision-context-toolbar";
import { useDecisionRailPhone } from "./decision-rail-context";
import { CardSourceFilter } from "./card-source-filter";
import { DeckPriorityBands, type DeckBandFilter } from "./deck-priority-bands";
import { SegmentedControl } from "./kumo/segmented-control";
import { Toolbar } from "./kumo/toolbar";
import { DECK_ASK_KINDS } from "@tedix/api-contract/utils/deck-ask";
import { ALL_CARD_SOURCES } from "@/lib/card-source-filter";
import { OS_COPY } from "@/shared/os-copy";
import { decisionText } from "@/shared/os-copy-decisions";
import type { DecisionDeckConfig } from "@tedix/api-contract/schemas/os-decision-deck";
import { memo, type ComponentProps } from "react";

type Option = { value: string; label: string };
type Props = {
	/** Priority bands, or none outside the live queue. */
	priority?: Omit<
		ComponentProps<typeof DeckPriorityBands>,
		"onBandChange" | "onOpen"
	>;
	onBandChange: (band: DeckBandFilter) => void;
	onOpen: (cardId: string) => void;
	config: DecisionDeckConfig;
	mode: string;
	kind: string;
	source: string;
	project: string;
	urgency: string;
	search: string;
	setMode: (value: string) => void;
	setKind: (value: string) => void;
	setSource: (value: string) => void;
	setProject: (value: string) => void;
	setUrgency: (value: string) => void;
	setSearch: (value: string) => void;
	setIndex: (value: number) => void;
	/** "All projects" first, then each project on the queue with its name. */
	projects: Option[];
	/** The chosen project's name. */
	projectName: string;
	sources: Option[];
};

/**
 * The toolbar redraws only when what it shows changes. Its handlers always
 * read the Deck's latest state, so answering a card never waits on it.
 */
export const DecisionDeckToolbar = memo(DeckToolbar, (before, after) =>
	(Object.keys(after) as (keyof Props)[]).every(
		(key) =>
			typeof after[key] === "function" ||
			before[key] === after[key] ||
			(typeof after[key] === "object" &&
				JSON.stringify(before[key]) === JSON.stringify(after[key])),
	),
);
function DeckToolbar({
	priority,
	onBandChange,
	onOpen,
	config,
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
	projects,
	projectName,
	sources,
}: Props) {
	const KIND_LABELS = OS_COPY.decisionDeck.kinds;
	const phone = useDecisionRailPhone();
	const activeFilterCount =
		Number(kind !== "all") +
		Number(mode === "decide" && source !== ALL_CARD_SOURCES) +
		Number(project !== "all") +
		Number(urgency !== "all") +
		Number(search.trim().length > 0);
	return (
		<DecisionContextToolbar
			activeFilterCount={activeFilterCount}
			children={
				<>
					<SegmentedControl
						ariaLabel={decisionText("Decisions view")}
						value={mode}
						onValueChange={(value) => {
							setMode(value);
							setIndex(0);
						}}
						options={[
							"decide",
							"waiting",
							"history",
							...(config.examples.length ? ["practice"] : []),
						].map((value) => {
							const fullLabel =
								value === "decide"
									? decisionText("For you")
									: value === "waiting"
										? decisionText("Everything waiting")
										: value === "history"
											? decisionText("Decision history")
											: decisionText("Try examples");
							const shortLabel =
								value === "waiting"
									? decisionText("Waiting")
									: value === "history"
										? decisionText("History")
										: value === "practice"
											? decisionText("Examples")
											: null;
							return {
								value,
								ariaLabel: fullLabel,
								label: shortLabel ? (
									<>
										<span className="sm:hidden">{shortLabel}</span>
										<span className="hidden sm:inline">{fullLabel}</span>
									</>
								) : (
									fullLabel
								),
							};
						})}
					/>
					{priority && (
						<DeckPriorityBands
							{...priority}
							onBandChange={onBandChange}
							onOpen={onOpen}
						/>
					)}
				</>
			}
			filters={
				<div className="fd-deck-filters">
					<Toolbar
						aria-label={decisionText("Filter decisions")}
						size="sm"
						orientation={phone ? "vertical" : "horizontal"}
						className={
							phone
								? "flex w-full flex-col [&>*:first-child]:rounded-l-none [&>*:first-child]:rounded-t-lg [&>*:not([aria-hidden='true']):not(:first-child)]:border-l-0 [&>*:not([aria-hidden='true']):not(:first-child)]:border-t [&>*:not([aria-hidden='true']):not([type='hidden']):not(:has(~_:not([aria-hidden='true']):not([type='hidden'])))]:rounded-r-none [&>*:not([aria-hidden='true']):not([type='hidden']):not(:has(~_:not([aria-hidden='true']):not([type='hidden'])))]:rounded-b-lg"
								: "flex w-full max-w-full"
						}
					>
						<Toolbar.InputGroup
							aria-label={decisionText("Find decisions")}
							className={phone ? "w-full" : "min-w-28 flex-1"}
						>
							<Toolbar.InputGroup.Addon>
								<MagnifyingGlassIcon size={14} aria-hidden="true" />
							</Toolbar.InputGroup.Addon>
							<Toolbar.InputGroup.Input
								aria-label={decisionText("Find decisions")}
								placeholder={decisionText("Find a decision")}
								maxLength={200}
								value={search}
								onChange={(event) => {
									setSearch(event.target.value);
									setIndex(0);
								}}
							/>
						</Toolbar.InputGroup>
						<DecisionFilterChip
							inToolbar
							label={kind === "all" ? "Kind" : KIND_LABELS[kind]}
							ariaLabel={decisionText("Decision kind")}
							value={kind}
							onValueChange={(value) => {
								setKind(value);
								setIndex(0);
							}}
							options={["all", ...DECK_ASK_KINDS, "drafted_not_sent"].map(
								(value) => ({
									value,
									label: KIND_LABELS[value],
								}),
							)}
						/>
						<CardSourceFilter
							inToolbar
							value={source}
							onValueChange={(value) => {
								setSource(value);
								setIndex(0);
							}}
							options={sources}
						/>
						<DecisionFilterChip
							inToolbar
							label={project === "all" ? "Project" : projectName}
							ariaLabel={decisionText("Decision project")}
							searchable
							value={project}
							onValueChange={(value) => {
								setProject(value);
								setIndex(0);
							}}
							options={projects}
						/>
						<DecisionFilterChip
							inToolbar
							label={
								urgency === "all"
									? "Urgency"
									: urgency === "now"
										? "Needs you now"
										: "Can wait"
							}
							ariaLabel={decisionText("Decision urgency")}
							value={urgency}
							onValueChange={(value) => {
								setUrgency(value);
								setIndex(0);
							}}
							options={[
								{ value: "all", label: decisionText("Any urgency") },
								{ value: "now", label: decisionText("Needs you now") },
								{ value: "later", label: decisionText("Can wait") },
							]}
						/>
					</Toolbar>
				</div>
			}
		/>
	);
}
