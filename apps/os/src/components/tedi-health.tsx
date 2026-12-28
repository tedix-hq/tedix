import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import { LoadError } from "@/components/kumo/alert";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	PageSection,
	SectionDescription,
	SectionTitle,
} from "@/components/kumo/page";
import { CopyableId } from "@/components/kumo/page-shell";
import { ListSkeleton } from "@/components/list-skeleton";
import { Text } from "@/components/kumo/text";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { formatDateTime } from "@/lib/time";

const DAY_MS = 24 * 60 * 60 * 1000;

export function TediHealth({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();
	const [windowEnd, setWindowEnd] = useState(Date.now);
	const query = useQuery(
		osQuery.analytics.getTediObservabilitySnapshot.queryOptions({
			input: {
				tediId,
				from: new Date(windowEnd - DAY_MS).toISOString(),
				to: new Date(windowEnd).toISOString(),
				limit: 100,
			},
			staleTime: 60_000,
		}),
	);
	const snapshot = query.data;
	const [expanded, setExpanded] = useState(false);
	const visibleTraces =
		snapshot?.traces.slice(0, expanded ? undefined : 5) ?? [];

	return (
		<PageSection aria-labelledby="tedi-health-title">
			<SectionTitle id="tedi-health-title">Health</SectionTitle>
			{query.isPending && <ListSkeleton rows={2} rowClassName="h-12" />}
			{query.isError && (
				<LoadError
					title="Health could not be loaded"
					error={query.error}
					onRetry={() => setWindowEnd(Date.now())}
					retrying={query.isFetching}
				/>
			)}
			{snapshot && (
				<>
					<SectionDescription>
						24 hours ending{" "}
						<time dateTime={snapshot.to}>{formatDateTime(snapshot.to)}</time>
					</SectionDescription>
					{snapshot.truncated && (
						<Text role="body" tone="secondary">
							Showing only the latest records; older activity is not counted.
							The totals and recent activity may be incomplete.
						</Text>
					)}
					<dl className="flex flex-wrap gap-x-8 gap-y-2">
						<div>
							<dt className="type-tedix-label text-kumo-subtle">Tool calls</dt>
							<dd className="type-tedix-metric">
								{formatCount(snapshot.metrics.invocations)}
							</dd>
						</div>
						<div>
							<dt className="type-tedix-label text-kumo-subtle">Tool errors</dt>
							<dd className="type-tedix-metric">
								{formatCount(snapshot.metrics.failedInvocations)}
							</dd>
						</div>
					</dl>
					<h3 className="type-tedix-body font-semibold">Recent activity</h3>
					{snapshot.traces.length === 0 ? (
						<Text role="body" tone="secondary">
							No activity in the last 24 hours.
						</Text>
					) : (
						<ul className="divide-y divide-kumo-line">
							{visibleTraces.map((trace) => (
								<li
									key={trace.traceId}
									className="grid gap-1 py-2 [overflow-wrap:anywhere]"
								>
									<Text role="label" weight="semibold">
										<time dateTime={trace.lastAt}>
											{formatDateTime(trace.lastAt)}
										</time>
									</Text>
									<Text role="caption" tone="secondary">
										{formatCount(trace.eventCount)}{" "}
										{trace.eventCount === 1 ? "event" : "events"}
										{" · "}
										{formatCount(trace.invocationCount)}{" "}
										{trace.invocationCount === 1 ? "tool call" : "tool calls"}
										{" · "}
										{formatCount(trace.failureCount)}{" "}
										{trace.failureCount === 1 ? "failure" : "failures"}
									</Text>
								</li>
							))}
						</ul>
					)}
					{snapshot.traces.length > 5 && (
						<Button
							variant="outline"
							size="sm"
							aria-expanded={expanded}
							onClick={() => setExpanded(!expanded)}
						>
							{expanded
								? "Show fewer activities"
								: `Show all ${snapshot.traces.length} activities`}
						</Button>
					)}
					{snapshot.traces.length > 0 && (
						<Collapsible>
							<CollapsibleDefaultTrigger>
								Advanced: activity IDs
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent>
								<dl className="m-0 grid gap-2 pt-2">
									{visibleTraces.map((trace) => (
										<div key={trace.traceId} className="min-w-0">
											<dt className="type-tedix-label text-kumo-subtle">
												{formatDateTime(trace.lastAt)}
											</dt>
											<dd className="m-0">
												<CopyableId value={trace.traceId} label="activity ID" />
											</dd>
										</div>
									))}
								</dl>
							</CollapsibleDefaultContent>
						</Collapsible>
					)}
				</>
			)}
		</PageSection>
	);
}
