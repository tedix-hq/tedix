import { LoadingArea } from "@/components/loading-area";
import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SectionDescription,
} from "@/components/kumo/page";
import { RunTimelineChart } from "@/components/run-timeline-chart";
import { workflowRunTimelineQueryOptions } from "@/lib/query-options/runs";

export function RunTimeline({ runId }: { runId: string }) {
	const timeline = useQuery({
		...workflowRunTimelineQueryOptions(runId),
		refetchInterval: (query) =>
			query.state.data &&
			["queued", "running", "paused"].includes(query.state.data.run.status)
				? 5_000
				: false,
	});
	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>What happened</SectionTitle>
					<SectionDescription>
						See which tasks ran together and where time was spent. Choose a step
						to read its request and result.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{timeline.isPending && (
				<LoadingArea className="h-48" label="Loading timeline" />
			)}
			{timeline.isError && (
				<LoadError
					title="Timeline unavailable"
					error={timeline.error}
					onRetry={() => timeline.refetch()}
					retrying={timeline.isFetching}
				/>
			)}
			{timeline.data && (
				<RunTimelineChart key={runId} timeline={timeline.data} />
			)}
		</PageSection>
	);
}
