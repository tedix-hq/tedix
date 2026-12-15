import { DecidedForYou } from "@/components/decided-for-you";
import type { ReactNode } from "react";
import type { ActivityFeedConfig } from "@tedix/api-contract/schemas/os-activity-feed";
import { OS_COPY } from "@/shared/os-copy";
import { DecisionContextRail } from "@/components/decision-context-rail";
import { FocusFeed } from "@/components/focus-feed";
import { WorkReadRegion } from "@/components/work-read-region";
import "./feed-timeline.css";
import "./focus-feed.css";

type Filter = keyof typeof OS_COPY.feed.filters;
export interface ActivityFeedNavigation {
	filter?: Filter;
	projectId?: string;
	day?: string;
	onFilterChange?: (filter: Filter) => void;
	apps?: ReactNode;
	showRunningNow?: boolean;
}

export function ActivityFeedApp(props: {
	config: ActivityFeedConfig;
	postsPerPage?: number;
	navigation?: ActivityFeedNavigation;
}) {
	return (
		<DecisionContextRail>
			<WorkReadRegion>
				{props.config.decidedForYou &&
					props.navigation?.showRunningNow !== false && <DecidedForYou />}
				<FocusFeed {...props} />
			</WorkReadRegion>
		</DecisionContextRail>
	);
}
