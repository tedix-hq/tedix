import { useRef } from "react";
import type { ActivityFeedConfig } from "@tedix/api-contract/schemas/os-activity-feed";
import { WorkReadNotice } from "@/components/work-read-region";
import { cardSourceOptions } from "@/lib/card-source-filter";
import { useAppWebMcpTools } from "@/lib/webmcp/use-app-webmcp-tools";
import { OS_COPY } from "@/shared/os-copy";
import { ActivityFeedFactorySource } from "./activity-feed-factory-source";
import { ActivityFeedSources } from "./activity-feed-sources";
import { buildActivityFeedTools } from "./activity-feed-webmcp-tools";
import { ActivityRunningNow } from "./activity-running-now";
import { DecisionContextSection } from "./decision-context-section";
import { DecisionContextToolbar } from "./decision-context-toolbar";
import {
	FocusFeedFilters,
	useFocusFeedFilters,
	type ActivityFeedNavigation,
} from "./focus-feed-filters";
import { FocusFeedList } from "./focus-feed-list";
import { Text } from "./kumo/text";
import { TodayPost } from "./today-post";
import { useFocusFeedData } from "./use-focus-feed-data";
import { useFocusFeedShortcuts } from "./use-focus-feed-shortcuts";

export function FocusFeed({
	config,
	postsPerPage,
	navigation,
}: {
	config: ActivityFeedConfig;
	postsPerPage?: number;
	navigation?: ActivityFeedNavigation;
}) {
	const filters = useFocusFeedFilters(navigation);
	const { overview, timeline, filter, who, actor, cardSource } = filters;
	const {
		status,
		request,
		onUpdate,
		projects,
		factories,
		changesSinceLook,
		readNotice,
		list,
	} = useFocusFeedData({
		config,
		postsPerPage,
		projectId: navigation?.projectId,
		day: navigation?.day,
		filter,
		who,
		actor,
		cardSource,
		overview,
		timeline,
	});
	const root = useRef<HTMLDivElement>(null);
	useAppWebMcpTools(
		"activity_feed",
		{ items: list.visible, busy: list.row.busy, react: list.row.onReact },
		buildActivityFeedTools,
		[],
	);
	useFocusFeedShortcuts(root);
	const today = config.today && (
		<div hidden={timeline}>
			<TodayPost
				config={config.today}
				onUpdate={onUpdate}
				compact
				changesSinceLook={changesSinceLook}
			/>
		</div>
	);
	return (
		<div
			ref={root}
			tabIndex={0}
			role="region"
			aria-label={OS_COPY.feed.timeline.region}
			aria-keyshortcuts="J K"
			className="feed-deck fd-feed focus-feed mx-auto w-full min-w-0 max-w-3xl pb-8"
			data-workspace-app-entry="activity-feed"
		>
			{config.scope === "organization" && (
				<ActivityFeedSources
					key={navigation?.projectId ?? "organization"}
					projectId={navigation?.projectId}
					pageSize={config.pageSize}
					request={request}
					onUpdate={onUpdate}
				/>
			)}
			{projects.map((p) => (
				<ActivityFeedSources
					key={p.id}
					projectId={p.id}
					pageSize={config.pageSize}
					request={request}
					onUpdate={onUpdate}
				/>
			))}
			{factories.sources.map((f) => (
				<ActivityFeedFactorySource
					key={`${f.source.workspaceId}-${f.source.label}`}
					sourceKey={`factory-${f.source.workspaceId}-${f.source.label}`}
					binding={f}
					onUpdate={onUpdate}
				/>
			))}
			<DecisionContextToolbar />
			{navigation?.showRunningNow !== false && (
				<ActivityRunningNow config={config} projectId={navigation?.projectId} />
			)}
			<FocusFeedFilters
				filters={filters}
				actors={list.actors}
				sourceOptions={cardSourceOptions(
					factories.sources.map((f) => f.source),
					factories.workspaceName,
				)}
				onFilterChange={navigation?.onFilterChange}
				today={today}
			/>
			{status && <p role="status">{status}</p>}
			<WorkReadNotice
				{...readNotice}
				failureMessage={OS_COPY.feed.timeline.updatesFailed}
			/>
			{!overview && today}
			<FocusFeedList
				list={list}
				overview={overview}
				timeline={timeline}
				stalled={filter === "stalled"}
				feedLabel={filters.feedLabel}
				hasFilters={filters.hasFilters}
			/>
			<DecisionContextSection title={OS_COPY.feed.timeline.preferences}>
				<Text>{OS_COPY.feed.timeline.hint}</Text>
				{navigation?.apps}
			</DecisionContextSection>
		</div>
	);
}
