import { germanCopy } from "@/shared/os-copy-de";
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
import { useHomeOutageCovers } from "@/lib/home-outage";
import { recentlyFinishedQueryOptions } from "@/lib/query-options/work-operations";
import { relativeTime } from "@/lib/time";
import { workHref, type WorkHomeSearch } from "@/lib/work-home-search";

export function RecentlyFinishedWork({
	project,
	group,
	q,
}: Pick<WorkHomeSearch, "project" | "group" | "q">) {
	const completed = useQuery(
		recentlyFinishedQueryOptions({ project, group, q }),
	);
	const covered = useHomeOutageCovers(completed.error);
	return (
		<LayerCard>
			<LayerCardSecondary className="flex flex-wrap items-center justify-between gap-2">
				<Text as="h2" role="label" weight="semibold" tone="strong">
					{germanCopy("Recently finished", "Kürzlich abgeschlossen")}
				</Text>
				<Link
					href={workHref({ tab: "done", project, group, q })}
					variant="navigation"
				>
					{germanCopy("All finished work", "Alle abgeschlossenen Aufgaben")}
				</Link>
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				{completed.isError && !covered ? (
					<LoadError
						title={germanCopy(
							"Finished work could not be loaded",
							"Abgeschlossene Aufgaben konnten nicht geladen werden",
						)}
						error={completed.error}
						retrying={completed.isFetching}
						onRetry={completed.refetch}
					/>
				) : !completed.data ? (
					<div
						aria-busy="true"
						aria-label={germanCopy(
							"Loading finished work",
							"Abgeschlossene Aufgaben werden geladen",
						)}
						className="px-4 py-3"
					>
						<ListSkeleton rows={2} rowClassName="h-8" />
					</div>
				) : completed.data.data.length === 0 ? (
					<Text as="p" className="px-4 py-3" tone="secondary">
						{germanCopy(
							"No finished tasks to show.",
							"Keine abgeschlossenen Aufgaben.",
						)}
					</Text>
				) : (
					<ul className="m-0 grid list-none divide-y divide-kumo-hairline p-0">
						{completed.data.data.map((item) => (
							<li key={item.id} className="min-w-0">
								<Link
									href={`/work/items/${item.id}`}
									variant="collection"
									className="flex w-full min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-none px-4 py-2.5"
								>
									<Text
										as="span"
										role="control"
										className="min-w-0 wrap-anywhere"
									>
										{item.title}
									</Text>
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
