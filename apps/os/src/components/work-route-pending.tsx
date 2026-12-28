import { Link } from "@/components/kumo/link";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { PageBack } from "@/components/kumo/page";
import { DetailLayout } from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { WorkQueueBack } from "@/components/work-queue-back";
import { WorkListSkeleton } from "@/components/work-surface-primitives";

export function RequestSkeleton() {
	return (
		<Skeleton
			className="h-60 w-full"
			role="status"
			aria-label="Loading request"
		/>
	);
}

export function WorkInteractionPending() {
	return (
		<DetailLayout
			back={<WorkQueueBack />}
			isPending
			summary={<Skeleton className="h-36 w-full" />}
		>
			<RequestSkeleton />
		</DetailLayout>
	);
}

export function ProjectBack() {
	return (
		<PageBack render={<OsRouterLink href="/work?tab=planned&plan=projects" />}>
			Projects
		</PageBack>
	);
}

export function WorkProjectPending() {
	return (
		<DetailLayout
			width="full"
			back={<ProjectBack />}
			isPending
			summary={<Skeleton className="h-28 w-full rounded-lg" />}
		>
			<WorkListSkeleton label="Loading project" />
		</DetailLayout>
	);
}

export function CaseBack() {
	return (
		<PageBack render={<OsRouterLink href="/work?tab=planned&plan=groups" />}>
			All work groups
		</PageBack>
	);
}

export function WorkCasePending() {
	return (
		<DetailLayout
			back={<CaseBack />}
			isPending
			summary={<Skeleton className="h-40 w-full rounded-lg" />}
		>
			<WorkListSkeleton label="Loading work group" />
		</DetailLayout>
	);
}

/** The route's pending state: the page's header as a skeleton, never a spinner. */
export function HomeExecutionPending() {
	return (
		<DetailLayout
			width="lg"
			back={<PageBack render={<Link href="/chat" />}>Chat</PageBack>}
			isPending
		/>
	);
}
