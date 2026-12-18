import { DecidedForYou } from "@/components/decided-for-you";
import type { ActivityFeedConfig } from "@tedix/api-contract/schemas/os-activity-feed";
import { DecisionContextRail } from "@/components/decision-context-rail";
import { FocusFeed } from "@/components/focus-feed";
import type { ActivityFeedNavigation } from "@/components/focus-feed-filters";
import { WorkReadRegion } from "@/components/work-read-region";
import "./feed-timeline.css";
import "./focus-feed.css";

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
