import type { UseQueryResult } from "@tanstack/react-query";
import type { AppTimeSeriesSchema } from "@tedix/api-contract/schemas/app-analytics-schemas";
import { lazy, type ReactNode, Suspense } from "react";
import type { z } from "zod";
import { AnalyticsQueryState, EventVolumeTable } from "./app-analytics/shared";
import { LoadingArea } from "./loading-area";

const EventVolumeChart = lazy(() =>
	import("./app-event-volume-chart").then((module) => ({
		default: module.EventVolumeChart,
	})),
);

/**
 * One independently read analytics section. A section that is still loading,
 * failed, or empty says so instead of disappearing, so a failed read never
 * looks like zero activity. A failed refresh keeps the earlier data on screen
 * and says it is earlier data; retry refetches this section's read alone.
 */
export function AnalyticsSection<T>({
	label,
	query,
	isEmpty,
	children,
}: {
	label: string;
	query: UseQueryResult<T>;
	isEmpty?: (data: T) => boolean;
	children: (data: T) => ReactNode;
}) {
	if (query.data === undefined) {
		return query.isError ? (
			<AnalyticsQueryState label={label} state="error" query={query} />
		) : (
			<AnalyticsQueryState label={label} state="loading" />
		);
	}
	const stale = query.isError ? (
		<AnalyticsQueryState label={label} state="stale" query={query} />
	) : null;
	if (isEmpty?.(query.data))
		return stale ?? <AnalyticsQueryState label={label} state="empty" />;
	return (
		<>
			{stale}
			{children(query.data)}
		</>
	);
}

export function EventVolumeSection({
	query,
}: {
	query: UseQueryResult<z.infer<typeof AppTimeSeriesSchema>>;
}) {
	return (
		<AnalyticsSection
			label="Event volume"
			query={query}
			isEmpty={(series) => series.buckets.length === 0}
		>
			{(series) => (
				<>
					<Suspense
						fallback={<LoadingArea className="h-60" label="Loading chart" />}
					>
						<EventVolumeChart buckets={series.buckets} />
					</Suspense>
					<EventVolumeTable buckets={series.buckets} />
				</>
			)}
		</AnalyticsSection>
	);
}
