import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { LoadError } from "@/components/kumo/alert";
import {
	PageSection,
	SectionHeader,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";

export function FactLifecycleChart() {
	const headingId = useId();
	useOsFormattingPreferences();
	const lifecycle = useQuery({
		...osQuery.flywheelHealth.factLifecycle.queryOptions({ input: {} }),
		staleTime: 60_000,
	});

	const data = lifecycle.data;
	const stages = data
		? [
				{ label: "Probation", count: data.probationCount },
				{
					label: "Active",
					count: data.totalFacts - data.probationCount - data.goldCount,
				},
				{ label: "Gold", count: data.goldCount },
			]
		: [];
	const maxCount = Math.max(1, ...stages.map(({ count }) => count));

	return (
		<PageSection aria-labelledby={headingId}>
			<SectionHeader>
				<SectionTitle id={headingId}>Fact lifecycle</SectionTitle>
			</SectionHeader>
			{lifecycle.isPending && (
				<Text role="body" tone="secondary" className="m-0">
					Loading fact counts…
				</Text>
			)}
			{lifecycle.isError && (
				<LoadError
					title="Fact counts are unavailable"
					error={lifecycle.error}
					onRetry={() => void lifecycle.refetch()}
					retrying={lifecycle.isFetching}
				/>
			)}
			{data && (
				<ul
					className="m-0 grid list-none gap-2 p-0"
					aria-label="Facts by stage"
				>
					{stages.map(({ label, count }) => (
						<li
							key={label}
							className="grid grid-cols-[5.5rem_minmax(0,1fr)_auto] items-center gap-3 type-tedix-body text-kumo-default"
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
