import { createPortal } from "react-dom";
import { DecisionToolbarSlots } from "./decision-toolbar-slots";
import { DecisionFilterChip } from "./decision-context-toolbar";
import { PopoverRoot, PopoverTrigger, PopoverContent } from "./kumo/popover";
import { Button } from "./kumo/button";
import { Input } from "./kumo/input";
import { CardSourceFilter } from "./card-source-filter";
import { DeckPriorityBands, type DeckBandFilter } from "./deck-priority-bands";

import { DECK_ASK_KINDS } from "@tedix/api-contract/utils/deck-ask";

import { OS_COPY } from "@/shared/os-copy";
import { useOsLocale } from "@/lib/use-os-locale";
import { decisionText } from "@/shared/os-copy-decisions";
import type { DecisionDeckConfig } from "@tedix/api-contract/schemas/os-decision-deck";
import { memo, useContext, type ComponentProps } from "react";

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
	useOsLocale();
	const KIND_LABELS = OS_COPY.decisionDeck.kinds;
	const slots = useContext(DecisionToolbarSlots);
	const input = (
		<Input
			aria-label={decisionText("Find decisions")}
			placeholder={decisionText("Find a decision")}
			maxLength={200}
			value={search}
			onChange={(event) => {
				setSearch(event.target.value);
				setIndex(0);
			}}
		/>
	);
	const filters = (
		<>
			{[
				{ value: "decide", label: "For you" },
				{ value: "waiting", label: "Everything waiting" },
				{ value: "history", label: "Decision history" },
				...(config.examples.length
					? [{ value: "practice", label: "Try examples" }]
					: []),
			].map((option) => (
				<Button
					key={option.value}
					variant="ghost"
					size="sm"
					aria-pressed={mode === option.value}
					onClick={() => {
						setMode(option.value);
						setIndex(0);
					}}
				>
					{decisionText(option.label)}
				</Button>
			))}
			<DecisionFilterChip
				label={kind === "all" ? decisionText("Kind") : KIND_LABELS[kind]}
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
				value={source}
				onValueChange={(value) => {
					setSource(value);
					setIndex(0);
				}}
				options={sources}
			/>
			<DecisionFilterChip
				label={project === "all" ? decisionText("Project") : projectName}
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
				label={
					urgency === "all"
						? decisionText("Urgency")
						: urgency === "now"
							? decisionText("Needs you now")
							: decisionText("Can wait")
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
			{priority && (
				<DeckPriorityBands
					{...priority}
					onBandChange={onBandChange}
					onOpen={onOpen}
				/>
			)}
		</>
	);
	if (slots)
		return (
			<>
				{slots.search && createPortal(input, slots.search)}
				{slots.filters && createPortal(filters, slots.filters)}
			</>
		);
	return (
		<div className="flex min-w-0 items-center gap-2">
			{input}
			<PopoverRoot>
				<PopoverTrigger render={<Button variant="outline" />}>
					{decisionText("Filter")}
				</PopoverTrigger>
				<PopoverContent align="end" className="grid w-64 gap-2 p-3">
					{filters}
				</PopoverContent>
			</PopoverRoot>
		</div>
	);
}
