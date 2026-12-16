import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/kumo/badge";
import { Link } from "@/components/kumo/link";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { WorkReadFailure } from "@/components/work-surface-primitives";
import { osQuery } from "@/lib/os-query-options";

/** Compact list of stalled recoveries and cadence promises, with links. */
export function WorkContinuityPanel() {
	const query = useQuery(
		osQuery.projects.getContinuity.queryOptions({ input: { after: "" } }),
	);
	const stalls = query.data?.stalls ?? [];
	const promises = query.data?.promises ?? [];
	return (
		<PageSection aria-labelledby="work-continuity">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="work-continuity">Continuity</SectionTitle>
					<SectionDescription>
						Recoveries that have stalled and the cadences areas promised to
						keep.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{query.isError ? (
				<WorkReadFailure
					title="Continuity could not be loaded"
					error={query.error}
					onRetry={() => query.refetch()}
					retrying={query.isFetching}
				/>
			) : query.isPending ? (
				<ul
					role="status"
					aria-busy="true"
					aria-label="Loading continuity"
					className="m-0 flex list-none flex-col gap-2 p-0"
				>
					{[0, 1, 2].map((row) => (
						<li key={row} className="flex flex-wrap items-center gap-2">
							<Skeleton className="h-5 w-16 rounded-full" />
							<Skeleton className="h-4 w-32" />
							<Skeleton className="h-4 w-48" />
						</li>
					))}
				</ul>
			) : stalls.length === 0 && promises.length === 0 ? (
				<Text tone="secondary">No stalled recoveries or cadence promises.</Text>
			) : (
				<ul className="m-0 flex list-none flex-col gap-2 p-0">
					{stalls.map((stall) => (
						<li
							key={`stall-${stall.scopeId}`}
							className="flex flex-wrap items-baseline gap-2"
						>
							<Badge variant={stall.needsYou ? "warning" : "neutral"}>
								Stalled
							</Badge>
							<Link variant="record" href={stall.href}>
								{stall.name}
							</Link>
							<Text tone="secondary">{stall.reason}</Text>
						</li>
					))}
					{promises.map((promise) => (
						<li
							key={`promise-${promise.scopeId}-${promise.start}`}
							className="flex flex-wrap items-baseline gap-2"
						>
							<Badge variant={promise.status === "kept" ? "success" : "error"}>
								{promise.status === "kept" ? "Kept" : "Missed"}
							</Badge>
							<Link variant="record" href={promise.href}>
								{promise.name}
							</Link>
							<Text tone="secondary">
								{promise.description} ({promise.delivered}/{promise.required})
							</Text>
						</li>
					))}
				</ul>
			)}
		</PageSection>
	);
}
