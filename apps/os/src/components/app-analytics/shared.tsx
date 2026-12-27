import { formatDurationMs } from "@/lib/time";
import { formatCount, formatPercentPoints } from "@/lib/format";
/**
 * Shared building blocks of the app analytics page: query-state cards,
 * freshness strip, metric cards, caller types and the event-volume table
 * beside the lazy chart.
 */

import type {
	AppActivityFreshnessSchema,
	AppTimeSeriesSchema,
} from "@tedix/api-contract/schemas/app-analytics-schemas";
import { ArrowDown, ArrowUp, Pulse, Users } from "@phosphor-icons/react";
import { useMemo } from "react";
import type { z } from "zod";
import { LoadingArea } from "@/components/loading-area";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";

import { Link } from "@/components/kumo/link";
import { Empty, EmptyDescription } from "@/components/kumo/empty";
import { IconFrame } from "@/components/kumo/icon-frame";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { Text } from "@/components/kumo/text";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import {
	formatActivityDay,
	formatAuditAction,
	formatBucketLabel,
	formatCurrentWindow,
	formatTimestamp,
	getCallerTypeDisplay,
} from "./format";

type ReadQuery = {
	error?: unknown;
	isFetching: boolean;
	refetch: () => Promise<unknown>;
};
type AppTimeSeries = z.infer<typeof AppTimeSeriesSchema>;
type AppActivityFreshness = z.infer<typeof AppActivityFreshnessSchema>;

/**
 * One analytics section's non-data state. `error` means the section has no
 * data; `stale` means a refresh failed and the data shown is from an earlier
 * read. Both offer a read-only retry of that section's query alone.
 */
export function AnalyticsQueryState({
	label,
	state,
	query,
}: {
	label: string;
	state: "loading" | "error" | "empty" | "stale";
	query?: ReadQuery;
}) {
	return (
		<Card>
			<CardContent>
				{state === "loading" ? (
					<LoadingArea
						className="h-24"
						label={`Loading ${label.toLowerCase()}`}
					/>
				) : state === "error" || state === "stale" ? (
					<LoadError
						error={query?.error}
						title={`${label} could not be ${state === "stale" ? "refreshed" : "loaded"}.`}
						help={
							state === "stale"
								? "Showing earlier data. Try again to refresh it."
								: undefined
						}
						onRetry={query ? () => query.refetch() : undefined}
						retrying={query?.isFetching}
					/>
				) : (
					<Empty appearance="inline" role="status" className="py-0!">
						<EmptyDescription>{`No ${label.toLowerCase()} in this period.`}</EmptyDescription>
					</Empty>
				)}
			</CardContent>
		</Card>
	);
}

/** Says how far back a read looked, and where older events are. */
export function OlderEventsNote({ since }: { since: string }) {
	return (
		<Text as="p" role="caption" tone="secondary" className="m-0 px-4 py-3">
			Only events since {formatActivityDay(since)} were searched here. Find
			older ones in the <Link to="/audit">audit trail</Link>.
		</Text>
	);
}

export function CallerTypesCard({ callerTypes }: { callerTypes: string[] }) {
	const display = useMemo(
		() => getCallerTypeDisplay(callerTypes),
		[callerTypes],
	);

	return (
		<Card>
			<CardContent className="flex min-h-[88px] items-center gap-4">
				<IconFrame appearance="fill" className="size-10">
					<Users size={20} aria-hidden />
				</IconFrame>
				<div className="min-w-0 space-y-1">
					{display.visible.length > 0 ? (
						<div className="flex flex-wrap gap-1.5">
							{display.visible.map((type) => (
								<Badge key={type.value} variant="secondary">
									{type.label}
								</Badge>
							))}
						</div>
					) : (
						<Text as="p" role="body" weight="medium" className="m-0">
							No caller auth types
						</Text>
					)}
					<Text as="p" role="caption" tone="secondary" className="m-0">
						Caller auth types
					</Text>
				</div>
			</CardContent>
		</Card>
	);
}

// =============================================================================
// Event volume table (the deferred chart's dataset, as plain markup)
// =============================================================================

export function EventVolumeTable({
	buckets,
}: {
	buckets: AppTimeSeries["buckets"];
}) {
	const maxTotal = Math.max(
		...buckets.map((bucket) => bucket.successEvents + bucket.failedEvents),
		1,
	);

	return (
		<Card>
			<CardHeader className="flex flex-row items-center justify-between">
				<CardTitle className="flex flex-wrap items-center gap-2">
					<Pulse size={16} aria-hidden />
					Event Volume
					<Badge variant="outline" className="font-normal">
						daily
					</Badge>
				</CardTitle>
				<div className="type-tedix-caption flex items-center gap-3 text-kumo-subtle">
					<span className="flex items-center gap-1">
						<span className="inline-block h-2 w-2 rounded-full bg-kumo-success" />
						Success
					</span>
					<span className="flex items-center gap-1">
						<span className="inline-block h-2 w-2 rounded-full bg-kumo-danger" />
						Failed
					</span>
				</div>
			</CardHeader>
			<CardContent flush>
				<Table scrollLabel="Daily event volume">
					<TableHeader>
						<TableRow>
							<TableHead>Day</TableHead>
							<TableHead className="w-40">Volume</TableHead>
							<TableHead className="text-right">Success</TableHead>
							<TableHead className="text-right">Failed</TableHead>
							<TableHead className="text-right">Total</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{buckets.map((bucket) => {
							const total = bucket.successEvents + bucket.failedEvents;
							return (
								<TableRow key={bucket.bucket}>
									<TableCell className="font-mono">
										{formatBucketLabel(bucket.bucket)}
									</TableCell>
									<TableCell>
										<div
											aria-hidden
											className="flex h-1.5 w-full max-w-36 overflow-hidden rounded-full bg-kumo-fill"
										>
											<span
												className="h-full bg-kumo-success"
												style={{
													width: `${(bucket.successEvents / maxTotal) * 100}%`,
												}}
											/>
											<span
												className="h-full bg-kumo-danger"
												style={{
													width: `${(bucket.failedEvents / maxTotal) * 100}%`,
												}}
											/>
										</div>
									</TableCell>
									<TableCell className="text-right text-kumo-success tabular-nums">
										{formatCount(bucket.successEvents)}
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{bucket.failedEvents > 0 ? (
											<Text as="span" role="body" tone="error">
												{formatCount(bucket.failedEvents)}
											</Text>
										) : (
											<Text as="span" role="body" tone="secondary">
												0
											</Text>
										)}
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{formatCount(total)}
									</TableCell>
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			</CardContent>
		</Card>
	);
}

// =============================================================================
// Components
// =============================================================================

export function ActivityFreshnessStrip({
	freshness,
}: {
	freshness: AppActivityFreshness;
}) {
	const latest = freshness.latestAuditEvent;
	const current = freshness.currentWindow;
	const hasCurrentWindow = current.totalEvents > 0;

	return (
		<Card>
			<CardContent>
				<div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
					<div className="space-y-1">
						<div className="flex flex-wrap items-center gap-2">
							<Badge
								variant={hasCurrentWindow ? "primary" : "outline"}
								className="font-normal"
							>
								Audit trail
							</Badge>
							<Text as="p" role="body" weight="medium" className="m-0">
								{latest
									? `Latest ${formatAuditAction(latest.action)} ${formatTimestamp(latest.timestamp)}`
									: "No audit event found"}
							</Text>
						</div>
						<Text as="p" role="label" tone="secondary" className="m-0">
							Current UTC hour: {formatCurrentWindow(current)}
						</Text>
					</div>
					<MetricGrid
						aria-label="Current-hour activity"
						columns={4}
						className="w-full lg:min-w-[520px]"
					>
						<MetricItem
							label="Events"
							value={formatCount(current.totalEvents)}
						/>
						<MetricItem
							label="Code execs"
							value={formatCount(current.codeExecutions)}
						/>
						<MetricItem
							label="Tool calls"
							value={formatCount(current.toolExecutions)}
						/>
						<MetricItem
							label="Errors"
							value={formatCount(current.toolErrors)}
						/>
					</MetricGrid>
				</div>
				{latest?.executionId && (
					<div className="type-tedix-caption mt-3 flex flex-wrap gap-x-4 gap-y-1 border-kumo-line border-t pt-3 text-kumo-subtle">
						<span>
							exec{" "}
							<Text
								as="span"
								role="label"
								tone="mono"
								className="text-kumo-default"
							>
								{latest.executionId.slice(0, 8)}…
							</Text>
						</span>
						{latest.traceId && (
							<span>
								trace{" "}
								<Text
									as="span"
									role="label"
									tone="mono"
									className="text-kumo-default"
								>
									{latest.traceId.slice(0, 8)}…
								</Text>
							</span>
						)}
						{latest.durationMs != null && (
							<span>{formatDurationMs(latest.durationMs)}</span>
						)}
						{latest.toolCount != null && (
							<span>{formatCount(latest.toolCount)} tools</span>
						)}
						{latest.namespaceCount != null && (
							<span>{formatCount(latest.namespaceCount)} namespaces</span>
						)}
					</div>
				)}
			</CardContent>
		</Card>
	);
}

/** Period-over-period change, shown after a metric value; nothing when flat. */
export function PeriodChange({ change }: { change?: number }) {
	if (change == null || change === 0) return null;
	return (
		<Badge
			variant={change > 0 ? "success" : "error"}
			className="gap-0.5 font-normal"
		>
			{change > 0 ? (
				<ArrowUp size={12} aria-hidden />
			) : (
				<ArrowDown size={12} aria-hidden />
			)}
			{formatPercentPoints(Math.abs(Math.round(change)))} vs prior
		</Badge>
	);
}
