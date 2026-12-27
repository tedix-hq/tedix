import { Wrench } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { MetricGrid } from "@/components/kumo/metric-grid";
import {
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { KumoTabs } from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { TelemetryStat } from "@/components/telemetry-stat";
import {
	EVENT_ROWS_LIMIT,
	OUTCOME_FILTERS,
} from "@/components/tool-telemetry-filters";
import {
	ToolBreakdownRowView,
	ToolEventRow,
} from "@/components/tool-telemetry-rows";
import {
	formatCount,
	formatPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import { isAuthorizationError } from "@/lib/orpc-error";
import { runtimeEventsInfiniteOptions } from "@/lib/query-options/tedis";
import { absoluteTime, formatDurationMs } from "@/lib/time";
import {
	deriveToolBreakdown,
	filterToolEvents,
	mergeToolEvents,
	summarizeToolEvents,
	type ToolOutcomeFilter,
	TOOL_EVENTS_LIMIT,
	toolWindowTruncated,
} from "@/lib/tool-events";

/** Tools listed in the breakdown before the remainder becomes a count. */
const BREAKDOWN_TOP_N = 10;

function ToolTelemetryEmpty({ filtered }: { filtered: boolean }) {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<Wrench size={20} />
				</EmptyMedia>
				<EmptyTitle>
					{filtered
						? "No tool calls match this filter"
						: "No tool calls recorded"}
				</EmptyTitle>
				<EmptyDescription>
					Calls appear here as this tedi uses tools.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

/**
 * Tool telemetry for one tedi: window summary, per-tool breakdown, and the
 * filtered event list.
 *
 * Two reads, one per settled kind, because `listEvents` filters by a single
 * `kind`. Neither may request the compact `summary` projection: the projection
 * drops `payload`, which is exactly where the tool name, latency, and error
 * live.
 */
export function ToolTelemetry({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();
	const [outcome, setOutcome] = useState<ToolOutcomeFilter>("all");
	const [tool, setTool] = useState<string | null>(null);

	const completed = useInfiniteQuery({
		...runtimeEventsInfiniteOptions({
			tediId,
			kind: "tool.completed",
			limit: TOOL_EVENTS_LIMIT,
		}),
		staleTime: 60_000,
	});
	const failed = useInfiniteQuery({
		...runtimeEventsInfiniteOptions({
			tediId,
			kind: "tool.failed",
			limit: TOOL_EVENTS_LIMIT,
		}),
		staleTime: 60_000,
	});

	const completedPages = completed.data?.pages;
	const failedPages = failed.data?.pages;
	const completedEvents = useMemo(
		() => completedPages?.flatMap((page) => page.events),
		[completedPages],
	);
	const failedEvents = useMemo(
		() => failedPages?.flatMap((page) => page.events),
		[failedPages],
	);

	const events = useMemo(
		() => mergeToolEvents(completedEvents ?? [], failedEvents ?? []),
		[completedEvents, failedEvents],
	);
	const breakdown = useMemo(
		() => deriveToolBreakdown(events, BREAKDOWN_TOP_N),
		[events],
	);
	const allToolCount = useMemo(
		() => deriveToolBreakdown(events).length,
		[events],
	);
	const visible = useMemo(
		() => filterToolEvents(events, { outcome, toolName: tool }),
		[events, outcome, tool],
	);
	const summary = summarizeToolEvents(events);

	const truncated = toolWindowTruncated(
		completedPages?.at(-1)?.nextBefore,
		failedPages?.at(-1)?.nextBefore,
	);
	const loadingOlder =
		completed.isFetchingNextPage || failed.isFetchingNextPage;
	const loadOlder = () => {
		if (completed.hasNextPage) void completed.fetchNextPage();
		if (failed.hasNextPage) void failed.fetchNextPage();
	};
	const pending = completed.isPending || failed.isPending;
	// A partial read is still a lie about totals — surface whichever failed
	// rather than quietly rendering half the ledger as the whole.
	const error = completed.error ?? failed.error ?? null;
	const refused = isAuthorizationError(error);
	const maxCalls = breakdown[0]?.calls ?? 0;

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Tool use</SectionTitle>
					<SectionDescription>
						Recent tool calls, how long they took, and any errors.
					</SectionDescription>
				</SectionHeading>
				<SectionActions className="max-sm:w-full">
					{completed.data && failed.data ? (
						<Badge variant="secondary">{summary.calls}</Badge>
					) : null}
					<div className="min-w-0 max-sm:w-full">
						<KumoTabs
							value={outcome}
							onValueChange={(value) => setOutcome(value as ToolOutcomeFilter)}
							className="w-full sm:w-auto"
							aria-label="Tool call outcome"
							size="sm"
							tabs={OUTCOME_FILTERS.map(({ id, label }) => ({
								value: id,
								label,
							}))}
						/>
					</div>
				</SectionActions>
			</SectionHeader>

			{pending && <ListSkeleton rows={2} />}

			{error != null && (
				<LoadError
					title={
						refused
							? "You do not have access to this tedi's tool use"
							: "Tool use could not be loaded"
					}
					error={error}
					onRetry={() => {
						void completed.refetch();
						void failed.refetch();
					}}
					retrying={completed.isFetching || failed.isFetching}
				/>
			)}

			{completed.data && failed.data && (
				<>
					<MetricGrid
						appearance="bounded"
						aria-label="Tool call summary"
						columns={5}
					>
						<TelemetryStat
							label="Tool calls"
							value={formatCount(summary.calls)}
						/>
						<TelemetryStat
							label="Failures"
							value={formatCount(summary.failures)}
							tone={summary.failures > 0 ? "danger" : "neutral"}
						/>
						<TelemetryStat
							label="Success rate"
							value={
								summary.successRate === null
									? "—"
									: formatPercent(summary.successRate, 0)
							}
							tone={
								summary.successRate !== null && summary.successRate < 0.9
									? "warn"
									: "neutral"
							}
						/>
						<TelemetryStat
							label="Usual response time"
							value={formatDurationMs(summary.medianLatencyMs) ?? "—"}
						/>
						<TelemetryStat
							label="Different tools"
							value={formatCount(summary.distinctTools)}
						/>
					</MetricGrid>

					<Text className="m-0" role="label" tone="secondary">
						{summary.calls === 0
							? "This tedi has not used any tools yet."
							: `Counts cover the last ${formatCount(summary.calls)} finished tool ${
									summary.calls === 1 ? "call" : "calls"
								}${
									summary.oldestAt
										? `, back to ${absoluteTime(summary.oldestAt)}`
										: ""
								}.`}
						{truncated
							? " Older calls have not been loaded, so the real numbers are higher."
							: ""}
					</Text>
					{truncated && (
						<div>
							<Button
								variant="secondary"
								size="sm"
								loading={loadingOlder}
								onClick={loadOlder}
							>
								Load older calls
							</Button>
						</div>
					)}

					{breakdown.length > 0 && (
						<div className="grid min-w-0 gap-1.5">
							<Text as="span" role="label" tone="secondary">
								Busiest tools · select one to filter the calls below
							</Text>
							<ul className="-mx-3 my-0 grid list-none gap-0.5 p-0">
								{breakdown.map((row) => (
									<ToolBreakdownRowView
										key={row.toolName}
										row={row}
										maxCalls={maxCalls}
										selected={tool === row.toolName}
										onSelect={() =>
											setTool((current) =>
												current === row.toolName ? null : row.toolName,
											)
										}
									/>
								))}
							</ul>
							{allToolCount > breakdown.length && (
								<Text className="m-0 px-3" role="label" tone="secondary">
									Showing the {formatCount(breakdown.length)} busiest of{" "}
									{formatCount(allToolCount)} tools used in this window.
								</Text>
							)}
						</div>
					)}

					{visible.length === 0 ? (
						<ToolTelemetryEmpty filtered={outcome !== "all" || tool !== null} />
					) : (
						<>
							<ul className="-mx-3 my-0 grid list-none gap-0.5 p-0">
								{visible.slice(0, EVENT_ROWS_LIMIT).map((event) => (
									<ToolEventRow key={event.id} event={event} />
								))}
							</ul>
							{visible.length > EVENT_ROWS_LIMIT && (
								<Text className="m-0 px-3" role="label" tone="secondary">
									Showing {formatCount(EVENT_ROWS_LIMIT)} of{" "}
									{formatCount(visible.length)} matching calls.
								</Text>
							)}
						</>
					)}
				</>
			)}
		</PageSection>
	);
}
