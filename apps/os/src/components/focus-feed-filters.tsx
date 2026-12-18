import { useState, type ReactNode } from "react";
import { CardSourceFilter } from "@/components/card-source-filter";
import { SectionHeader, SectionTitle } from "@/components/kumo/page";
import type { cardSourceOptions } from "@/lib/card-source-filter";
import { ACTIVITY_WHO, type ActivityWho } from "@/lib/feed-timeline";
import { OS_COPY } from "@/shared/os-copy";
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
	const filter = navigation?.filter ?? "all";
	const filtered = filter !== "all";
	// "All" is the ranked, budgeted view; any narrower choice is the full timeline.
	const timeline = filtered || who !== "all" || !!navigation?.day;
	const filterLabel =
		filter === "history"
			? OS_COPY.feed.timeline.finished
			: filter === "stalled"
				? OS_COPY.feed.timeline.stalled
				: OS_COPY.feed.filters[filter];
	const emptyMessage =
		filter === "history"
			? OS_COPY.feed.timeline.noFinished
			: filter === "stalled"
				? OS_COPY.feed.timeline.noStalled
				: OS_COPY.feed.timeline.noMatch;
	const [cardSource, setCardSource] = useCardSourceFilter();
	const overview = navigation?.showRunningNow === false && !timeline;
	const feedLabel = filtered
		? filterLabel
		: timeline
			? OS_COPY.feed.timeline.whoRegion(OS_COPY.feed.timeline.who[who])
			: OS_COPY.feed.timeline.forYou;
	return {
		filter,
		filtered,
		filterLabel,
		feedLabel,
		emptyMessage: filtered ? emptyMessage : OS_COPY.feed.timeline.empty,
		timeline,
		overview,
		who,
		setWho,
		cardSource,
		setCardSource,
	};
}

export function FocusFeedFilters({
	filters: {
		who,
		setWho,
		cardSource,
		setCardSource,
		filtered,
		filterLabel,
		overview,
	},
	sourceOptions,
	onFilterChange,
	today,
}: {
	filters: ReturnType<typeof useFocusFeedFilters>;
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
			{sourceFilter}
		</div>
	);
	if (filtered)
		return (
			<SectionHeader className="items-center">
				<SectionTitle>{filterLabel}</SectionTitle>
				{sourceFilter}
				{onFilterChange ? (
					<Button
						variant="ghost"
						onClick={() => {
							setWho("all");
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
			<CollapsibleDefaultTrigger>Feed options</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				{chips}
				{today}
			</CollapsibleDefaultContent>
		</Collapsible>
	) : (
		chips
	);
}
