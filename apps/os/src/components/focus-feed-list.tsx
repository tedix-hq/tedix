import { Fragment, useState, useTransition } from "react";
import { feedStoryActor } from "@tedix/api-contract/utils/feed-story";
import type { FocusItem } from "@tedix/api-contract/utils/focus-feed";
import { Collection, PageSection } from "@/components/kumo/page";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	activityDays,
	collapseActivity,
	stalledCauses,
} from "@/lib/feed-timeline";
import { osLocale } from "@/lib/format";
import { useTediNames } from "@/lib/use-tedi-names";
import { OS_COPY } from "@/shared/os-copy";
import { germanCopy } from "@/shared/os-copy-de";
import { ActivityGroupRow } from "./activity-group-row";
import { FocusRow } from "./focus-feed-row";
import { Button } from "./kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "./kumo/collapsible";
import { Text } from "./kumo/text";
import { StalledCauseRow } from "./stalled-cause-row";
import type { useFocusFeedData } from "./use-focus-feed-data";

export function FocusFeedList({
	overview,
	timeline,
	stalled,
	feedLabel,
	hasFilters,
	list: {
		visible,
		problems,
		needs,
		visibleUpdates,
		hasUpdates,
		handled,
		waiting,
		heldOpen,
		handledOpen,
		setHeldOpen,
		setHandledOpen,
		timeZone,
		now,
		loading,
		failed,
		hasItems,
		preferencesHideItems,
		hasMoreUpdates,
		showMoreUpdates,
		more,
		searching,
		historyAtStart,
		sparseHistory,
		loadEarlier,
		projectLabel,
		row,
	},
}: {
	overview: boolean;
	timeline: boolean;
	stalled: boolean;
	feedLabel: string;
	hasFilters: boolean;
	list: ReturnType<typeof useFocusFeedData>["list"];
}) {
	const names = useTediNames();
	const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	// Revealing a long list renders in the background so the toggle stays responsive.
	const [revealing, reveal] = useTransition();
	const noUpdates =
		overview || timeline
			? visible.length === 0
			: needs.length === 0 && !hasUpdates && visible.length === 0;
	const render = (item: FocusItem, budgeted = false) => (
		<FocusRow
			key={item.id}
			item={item}
			actor={feedStoryActor(item, names)}
			project={projectLabel(item.projectId)}
			budgeted={budgeted && item.importance !== "critical"}
			{...row}
		/>
	);
	const toggleGroup = (key: string) =>
		setOpenGroups((open) => {
			const next = new Set(open);
			if (!next.delete(key)) next.add(key);
			return next;
		});
	// Stalled work reads by cause: a repeat is one row with a count, not a list.
	const causes = (list: FocusItem[]) => (
		<Collection role="list" aria-label={OS_COPY.feed.timeline.stalledList}>
			{stalledCauses(list).map((group) =>
				// A stall that happened once is its own record already.
				group.items.length === 1 ? (
					render(group.items[0]!)
				) : (
					<Fragment key={group.key}>
						<StalledCauseRow
							group={group}
							actor={feedStoryActor(group.items[0]!, names)}
							project={projectLabel(group.items[0]!.projectId)}
							open={openGroups.has(group.key)}
							onToggle={() => toggleGroup(group.key)}
						/>
						{openGroups.has(group.key) && group.items.map((i) => render(i))}
					</Fragment>
				),
			)}
		</Collection>
	);
	const days = (list: FocusItem[], budgeted = false) =>
		activityDays(list, timeZone, now, osLocale()).map((day) => (
			<PageSection key={day.day} aria-label={day.label} className="ft-day">
				<h3 className="ft-day-label">{day.label}</h3>
				<Collection role="list">
					{collapseActivity(day.items).map((entry) =>
						entry.kind === "item" ? (
							render(entry.item, budgeted)
						) : (
							<Fragment key={entry.key}>
								<ActivityGroupRow
									id={entry.key}
									items={entry.items}
									actor={feedStoryActor(entry.items[0]!, names)}
									by={entry.by}
									open={openGroups.has(entry.key)}
									onToggle={() => toggleGroup(entry.key)}
								/>
								{openGroups.has(entry.key) &&
									entry.items.map((i) => render(i, budgeted))}
							</Fragment>
						),
					)}
				</Collection>
			</PageSection>
		));
	return (
		<>
			<div
				id="feed-receipts"
				role="feed"
				aria-label={feedLabel}
				aria-busy={loading || revealing || searching}
			>
				{overview ? (
					<>
						{visible.length > 0 && (
							<Collection
								appearance="inline"
								role="list"
								className="activity-post-list divide-y-0"
							>
								{visible.map((item) => render(item))}
							</Collection>
						)}
					</>
				) : stalled ? (
					visible.length > 0 && causes(visible)
				) : timeline ? (
					days(visible)
				) : (
					<>
						{problems.length > 0 && (
							<PageSection
								aria-label={OS_COPY.feed.timeline.wentWrong}
								className="ft-day"
							>
								<h3 className="ft-day-label">
									{OS_COPY.feed.timeline.wentWrong}
								</h3>
								{causes(problems)}
							</PageSection>
						)}
						{days([...needs, ...visibleUpdates], true)}
						{waiting.length > 0 && (
							<Collapsible
								open={heldOpen}
								onOpenChange={(open) => reveal(() => setHeldOpen(open))}
							>
								<CollapsibleTrigger className="w-full justify-start">
									{heldOpen
										? OS_COPY.feed.timeline.lowerPriorityHide
										: OS_COPY.feed.timeline.lowerPriority(waiting.length)}
								</CollapsibleTrigger>
								<CollapsibleContent>{days(waiting)}</CollapsibleContent>
							</Collapsible>
						)}
						{handled.length > 0 && (
							<Collapsible
								render={<section />}
								className="focus-handled"
								open={handledOpen}
								onOpenChange={(open) => reveal(() => setHandledOpen(open))}
							>
								<CollapsibleTrigger className="w-full justify-start">
									{OS_COPY.feed.timeline.handled(handled.length)}
								</CollapsibleTrigger>
								<CollapsibleContent>{days(handled)}</CollapsibleContent>
							</Collapsible>
						)}
					</>
				)}
				{hasMoreUpdates && (
					<Button variant="ghost" onClick={showMoreUpdates}>
						{germanCopy("More updates", "Weitere Meldungen")}
					</Button>
				)}
			</div>
			{loading && !failed && !hasItems && (
				<div role="status" aria-label={OS_COPY.feed.timeline.opening}>
					<ListSkeleton />
				</div>
			)}
			{!loading && !failed && !searching && noUpdates && (
				<div role="status">
					<Text tone="secondary">
						{hasFilters || preferencesHideItems
							? OS_COPY.feed.timeline.filteredUpdates
							: OS_COPY.feed.timeline.nothingNew}
					</Text>
				</div>
			)}
			{(more || searching) && (
				<Button
					variant="ghost"
					className="focus-more"
					onClick={loadEarlier}
					disabled={loading || searching}
				>
					{OS_COPY.feed.timeline.earlier}
				</Button>
			)}
			<p role="status" className="type-tedix-caption text-kumo-subtle">
				{searching
					? OS_COPY.feed.timeline.earlierSearching
					: historyAtStart
						? OS_COPY.feed.timeline.earlierStart
						: sparseHistory
							? OS_COPY.feed.timeline.earlierSparse
							: null}
			</p>
		</>
	);
}
