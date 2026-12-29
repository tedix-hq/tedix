import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { LoadError } from "@/components/kumo/alert";
import {
	PageSection,
	SectionHeader,
	SectionTitle,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";

const stageRowClassName =
	"grid grid-cols-[5.5rem_minmax(0,1fr)_auto] items-center gap-3 type-tedix-body";

export function FactLifecycleChart() {
	const headingId = useId();
	useOsFormattingPreferences();
	const lifecycle = useQuery({
		...osQuery.flywheelHealth.factLifecycle.queryOptions({ input: {} }),
		staleTime: 60_000,
	});

	const data = lifecycle.data;
	const stages =
		data && data.totalFacts !== 0
			? [
					{ label: "New", count: data.probationCount },
					{
						label: "In use",
						count: Math.max(
							0,
							data.totalFacts - data.probationCount - data.goldCount,
						),
					},
					{ label: "Proven", count: data.goldCount },
				]
			: [];
	const maxCount = Math.max(1, ...stages.map(({ count }) => count));

	return (
		<PageSection aria-labelledby={headingId}>
			<SectionHeader>
				<SectionTitle id={headingId}>How proven the facts are</SectionTitle>
			</SectionHeader>
			{lifecycle.isPending && (
				<div
					role="status"
					aria-label="Loading fact counts"
					className="grid gap-2"
				>
					{[1, 2, 3].map((row) => (
						<div
							key={row}
							aria-hidden="true"
							className={`${stageRowClassName} h-lh`}
						>
							<Skeleton className="h-4 w-16" />
							<Skeleton className="h-2 rounded-full" />
							<div className="min-w-[7ch]">
								<Skeleton className="ml-auto h-4 w-6" />
							</div>
						</div>
					))}
				</div>
			)}
			{lifecycle.isError && (
				<LoadError
					title="Fact counts are unavailable"
					error={lifecycle.error}
					onRetry={() => void lifecycle.refetch()}
					retrying={lifecycle.isFetching}
				/>
			)}
			{data?.totalFacts === 0 && (
				<p className="type-tedix-body text-kumo-subtle">No facts yet</p>
			)}
			{stages.length > 0 && (
				<ul
					className="m-0 grid list-none gap-2 p-0"
					aria-label="Facts by stage"
				>
					{stages.map(({ label, count }) => (
						<li
							key={label}
							className={`${stageRowClassName} text-kumo-default`}
						>
							<span>{label}</span>
							<div
								aria-hidden="true"
								className="h-2 overflow-hidden rounded-full bg-kumo-fill"
							>
								<div
									className="h-full rounded-full bg-kumo-brand"
									style={{ width: `${(count / maxCount) * 100}%` }}
								/>
							</div>
							<span className="min-w-[7ch] text-end tabular-nums">
								{formatCount(count)}
							</span>
						</li>
					))}
				</ul>
			)}
		</PageSection>
	);
}
