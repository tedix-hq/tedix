import { OfficeActivityTimeline } from "@/components/office-activity-timeline";
import { WeeklyDecisionDigest } from "@/components/weekly-decision-digest";
import { DeckAttentionMetrics } from "@/components/deck-attention-metrics";
import { useQuery } from "@tanstack/react-query";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { PageShell } from "@/components/kumo/page-shell";
import { OfficeReadError } from "@/components/office-read-error";
import { OfficeLeaderboard } from "@/components/office-leaderboard";
import { SessionRequestsSection } from "@/components/work-session-requests";
import { SessionRequestsSort } from "@/components/work-session-requests-sort";
import { SupportAttention } from "@/components/support-attention";
import { Text } from "@/components/kumo/text";
import { useOsFormattingPreferences } from "@/lib/format";
import { agentSessionRequestsQueryOptions } from "@/lib/query-options/work-operations";
import { startOfToday } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { OfficeSummary, TodayTiles } from "@/components/office-summary";
import { Knocks } from "@/components/office-knocks-list";
import { Activity } from "@/components/office-activity";
import { Notebook } from "@/components/office-notebook";

export function OfficeApp() {
	useOsFormattingPreferences();
	const since = startOfToday();
	const context = useOsOperationalContext();
	const canReadSessions = context.data?.panelAccess?.agentSessions === true;
	const requests = useQuery({
		...agentSessionRequestsQueryOptions(),
		enabled: canReadSessions,
	});
	return (
		<PageShell
			width="lg"
			title="For you"
			description={<OfficeSummary since={since} />}
			announceDescription
			data-workspace-app-entry="office"
		>
			<Knocks since={since} />
			<div className="grid gap-5">
				<TodayTiles since={since} />
				<Activity
					canReadSessions={canReadSessions}
					checkingAccess={context.isPending}
				/>
			</div>
			<Collapsible>
				<CollapsibleDefaultTrigger>Decision context</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<div className="grid gap-5">
						<DeckAttentionMetrics />
						<WeeklyDecisionDigest />
					</div>
				</CollapsibleDefaultContent>
			</Collapsible>
			<OfficeActivityTimeline />
			<OfficeLeaderboard />
			<Notebook since={since} />
			<SupportAttention />
			{!context.isPending && !canReadSessions && (
				<Text tone="secondary">
					Session requests are unavailable for this account.
				</Text>
			)}
			{canReadSessions && requests.data && (
				<>
					<SessionRequestsSort rows={requests.data.data} />
					<SessionRequestsSection
						rows={requests.data.data}
						unprocessedEvents={requests.data.unprocessedEvents}
					/>
				</>
			)}
			{canReadSessions && requests.isError && (
				<OfficeReadError
					resource="your requests"
					error={requests.error}
					onRetry={requests.refetch}
					retrying={requests.isFetching}
				/>
			)}
		</PageShell>
	);
}
