import { createContext, useState, type ReactNode } from "react";
import { CardSourceFilter } from "@/components/card-source-filter";
import { DecisionFilterChip } from "@/components/decision-context-toolbar";
import { SectionHeader, SectionTitle } from "@/components/kumo/page";
import type { cardSourceOptions } from "@/lib/card-source-filter";
import { ALL_CARD_SOURCES } from "@/lib/card-source-filter";
import { ACTIVITY_WHO, type ActivityWho } from "@/lib/feed-timeline";
import { OS_COPY } from "@/shared/os-copy";
import { germanCopy } from "@/shared/os-copy-de";
import { Button } from "./kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "./kumo/collapsible";
import { Link } from "./kumo/link";
import { SegmentedControl } from "./kumo/segmented-control";
import { useCardSourceFilter } from "./use-card-source-filter";

export type ActivityFeedFilter = keyof typeof OS_COPY.feed.filters;

/** Work lists what waits for you in the tab beside its feed, so the feed does not repeat it. */
export const FeedBesideNeedsYou = createContext(false);

export interface ActivityFeedNavigation {
	filter?: ActivityFeedFilter;
	projectId?: string;
	day?: string;
	onFilterChange?: (filter: ActivityFeedFilter) => void;
	apps?: ReactNode;
	showRunningNow?: boolean;
}

export function useFocusFeedFilters(navigation?: ActivityFeedNavigation) {
	const [who, setWho] = useState<ActivityWho>("all");
	/** One person, tedi or agent by the name their rows show; empty is everyone. */
	const [actor, setActor] = useState("");
	const filter = navigation?.filter ?? "all";
	const filtered = filter !== "all";
	// "All" is the ranked, budgeted view; any narrower choice is the full timeline.
	const timeline =
		filtered || who !== "all" || actor !== "" || !!navigation?.day;
	const filterLabel =
		filter === "history"
			? OS_COPY.feed.timeline.finished
			: filter === "stalled"
				? OS_COPY.feed.timeline.stalled
				: OS_COPY.feed.filters[filter];
	const [cardSource, setCardSource] = useCardSourceFilter();
	const hasFilters =
		timeline ||
		cardSource !== ALL_CARD_SOURCES ||
		Boolean(navigation?.projectId);
	const overview = navigation?.showRunningNow === false && !timeline;
	const feedLabel = filtered
		? filterLabel
		: timeline
			? OS_COPY.feed.timeline.whoRegion(actor || OS_COPY.feed.timeline.who[who])
			: OS_COPY.feed.timeline.forYou;
	return {
		filter,
		filtered,
		filterLabel,
		feedLabel,
		hasFilters,
		timeline,
		overview,
		who,
		setWho,
		actor,
		setActor,
		cardSource,
		setCardSource,
	};
}

export function FocusFeedFilters({
	filters: {
		who,
		setWho,
		actor,
		setActor,
		cardSource,
		setCardSource,
		filtered,
		filterLabel,
		overview,
	},
	actors,
	sourceOptions,
	onFilterChange,
	today,
}: {
	filters: ReturnType<typeof useFocusFeedFilters>;
	/** Everyone with a row in the loaded activity. */
	actors: readonly string[];
	sourceOptions: ReturnType<typeof cardSourceOptions>;
	onFilterChange?: ActivityFeedNavigation["onFilterChange"];
	today: ReactNode;
}) {
	const sourceFilter = (
		<CardSourceFilter
			value={cardSource}
			onValueChange={setCardSource}
			options={sourceOptions}
		/>
	);
	const names = actor && !actors.includes(actor) ? [actor, ...actors] : actors;
	const actorFilter = names.length > 1 && (
		<DecisionFilterChip
			label={actor || OS_COPY.feed.timeline.everyone}
			ariaLabel={OS_COPY.feed.timeline.actorFilter}
			value={actor}
			onValueChange={setActor}
			options={[
				{ value: "", label: OS_COPY.feed.timeline.everyone },
				...names.map((name) => ({ value: name, label: name })),
			]}
		/>
	);
	const chips = (
		<div className="ft-chips flex min-w-0 flex-wrap items-center gap-1">
			<SegmentedControl
				ariaLabel={OS_COPY.feed.timeline.whoGroup}
				value={who}
				onValueChange={setWho}
				options={ACTIVITY_WHO.map((value) => ({
					value,
					label: OS_COPY.feed.timeline.who[value],
				}))}
			/>
			{actorFilter}
			{sourceFilter}
		</div>
	);
	if (filtered)
		return (
			<SectionHeader className="items-center">
				<SectionTitle>{filterLabel}</SectionTitle>
				{actorFilter}
				{sourceFilter}
				{onFilterChange ? (
					<Button
						variant="ghost"
						onClick={() => {
							setWho("all");
							setActor("");
							onFilterChange("all");
						}}
					>
						{OS_COPY.feed.timeline.showAllActivity}
					</Button>
				) : (
					<Link href="/work?tab=in-progress">
						{OS_COPY.feed.timeline.showAllActivity}
					</Link>
				)}
			</SectionHeader>
		);

	return overview ? (
		<Collapsible>
			<CollapsibleDefaultTrigger>
				{germanCopy("Feed options", "Aktivitätsoptionen")}
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				{chips}
				{today}
			</CollapsibleDefaultContent>
		</Collapsible>
	) : (
		chips
	);
}
