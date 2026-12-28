import { useQuery } from "@tanstack/react-query";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { SectionTitle } from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { WorkReadFailure } from "@/components/work-surface-primitives";
import { useOsFormattingPreferences } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { startOfToday, startOfTomorrow } from "@/lib/time";
import { useNow } from "@/lib/use-now";
import { workRefreshOptions } from "@/lib/work-refresh";

export function ProjectTodayTotalsApp({ projectId }: { projectId: string }) {
	useOsFormattingPreferences();
	const now = new Date(useNow(true, 60_000));
	const query = useQuery({
		...osQuery.projects.getTodayTotals.queryOptions({
			input: {
				id: projectId,
				workOnly: true,
				since: startOfToday(now),
				until: startOfTomorrow(now),
			},
		}),
		...workRefreshOptions,
	});
	const counts =
		query.data && "work" in query.data ? query.data.work : undefined;

	return (
		<section
			className="grid gap-2"
			aria-label="Today's Work"
			aria-busy={query.isPending || undefined}
		>
			<SectionTitle>Today</SectionTitle>
			{counts ? (
				<MetricGrid columns={3} appearance="bounded">
					<MetricItem
						label="Completed"
						value={counts.completed}
						emphasis="metric"
					/>
					<MetricItem
						label="Changes saved"
						value={counts.landed}
						emphasis="metric"
					/>
					<MetricItem label="Opened" value={counts.opened} emphasis="metric" />
				</MetricGrid>
			) : query.isPending ? (
				<MetricGrid columns={3} appearance="bounded" aria-hidden>
					{["completed", "landed", "opened"].map((metric) => (
						<MetricItem
							key={metric}
							label={<Skeleton className="h-4 w-16 max-w-full" />}
							value={<Skeleton className="h-8 w-10 max-w-full" />}
							emphasis="metric"
						/>
					))}
				</MetricGrid>
			) : (
				<WorkReadFailure
					title="Today’s totals unavailable"
					error={query.error}
					onRetry={() => void query.refetch()}
				/>
			)}
		</section>
	);
}
