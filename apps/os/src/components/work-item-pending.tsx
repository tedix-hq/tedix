import { useSearch } from "@tanstack/react-router";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { PageBack } from "@/components/kumo/page";
import { DetailLayout } from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { WORK_ITEM_TABS } from "@/lib/work-route-search";
import { WorkListSkeleton } from "./work-surface-primitives";

export function WorkItemBack() {
	const { news } = useSearch({ strict: false }) as { news?: string };
	// Opened from a notice: back to the list of notices, not to all work.
	if (news)
		return <PageBack render={<OsRouterLink href="/inbox" />}>Inbox</PageBack>;
	return (
		<PageBack render={<OsRouterLink href="/work?tab=planned" />}>
			All work
		</PageBack>
	);
}

/** The route's pending frame: the detail layout's skeleton, never a spinner. */
export function WorkItemPending() {
	return (
		<DetailLayout
			back={<WorkItemBack />}
			isPending
			tabs={
				<div
					aria-hidden
					className="flex gap-4 border-kumo-hairline border-b pb-2"
				>
					{WORK_ITEM_TABS.map((tab) => (
						<Skeleton key={tab} className="h-5 w-16" />
					))}
				</div>
			}
			summary={<Skeleton className="h-64 w-full rounded-lg" />}
		>
			<WorkListSkeleton rows={4} label="Loading task" />
		</DetailLayout>
	);
}
