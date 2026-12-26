import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { workItemListQueryOptions } from "@/lib/query-options/work";
import { relativeTime } from "@/lib/time";
import {
	workGroupScopeFilters,
	workHref,
	type WorkHomeSearch,
	workTitleFilter,
} from "@/lib/work-home-search";

export function RecentlyFinishedWork({
	project,
	group,
	q,
}: Pick<WorkHomeSearch, "project" | "group" | "q">) {
	const completed = useQuery(
		workItemListQueryOptions({
			projectId: project,
			...workGroupScopeFilters(group),
			titleContains: workTitleFilter(q),
			disposition: "completed",
			sortBy: "completion",
			limit: 3,
		}),
	);
	return (
		<LayerCard>
			<LayerCardSecondary className="flex flex-wrap items-center justify-between gap-2">
				<Text as="h2" role="label" weight="semibold" tone="strong">
					Recently finished
				</Text>
				<Link
					href={workHref({ tab: "done", project, group, q })}
					variant="navigation"
				>
					All finished work
				</Link>
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				{completed.isError ? (
					<LoadError
						className="m-3 w-auto"
						title="Finished work could not be loaded"
						error={completed.error}
						retrying={completed.isFetching}
						onRetry={completed.refetch}
					/>
				) : completed.isPending ? (
					<div
						aria-busy="true"
						aria-label="Loading finished work"
						className="px-4 py-3"
					>
						<Text as="p" tone="secondary" role="caption">
							Loading finished work…
						</Text>
						<ListSkeleton rows={2} rowClassName="h-8" />
					</div>
				) : completed.data.data.length === 0 ? (
					<Text as="p" className="px-4 py-3" tone="secondary">
						No finished tasks to show.
					</Text>
				) : (
					<ul className="m-0 grid list-none divide-y divide-kumo-hairline p-0">
						{completed.data.data.map((item) => (
							<li key={item.id} className="min-w-0">
								<Link
									href={`/work/items/${item.id}`}
									variant="collection"
									className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-none px-4 py-2.5"
								>
									<span className="min-w-0 wrap-anywhere">{item.title}</span>
									{item.completedAt && (
										<time
											dateTime={item.completedAt}
											className="text-kumo-subtle type-tedix-caption"
										>
											{relativeTime(item.completedAt)}
										</time>
									)}
								</Link>
							</li>
						))}
					</ul>
				)}
			</LayerCardPrimary>
		</LayerCard>
	);
}
