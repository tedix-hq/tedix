import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/kumo/badge";
import { Link } from "@/components/kumo/link";
import { SectionCollection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { WORK_STREAM_STAGE_LABELS } from "@/components/work-cases-pages";
import {
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { formatCount } from "@/lib/format";
import { workCaseListQueryOptions } from "@/lib/query-options/work";
import { absoluteDate } from "@/lib/time";
import { workHref } from "@/lib/work-home-search";

const OPEN_EPIC_STAGES = [
	"investigating",
	"planning",
	"executing",
	"monitoring",
] as const;

/** The project's epics that are not closed, each with its stage and target date. */
export function ProjectEpics({ projectId }: { projectId: string }) {
	const epics = useQuery(
		workCaseListQueryOptions({
			projectId,
			stages: [...OPEN_EPIC_STAGES],
			limit: 100,
		}),
	);
	if (epics.isError)
		return (
			<WorkReadFailure
				title="Open work groups unavailable"
				fallback="This project's work groups could not be loaded. Try again."
				error={epics.error}
				onRetry={() => epics.refetch({ cancelRefetch: false })}
				retrying={epics.isFetching}
			/>
		);
	const groups = epics.data?.data ?? [];
	return (
		<SectionCollection
			title="Open work groups"
			description="Bigger pieces of work in this project that are not closed yet."
			empty="No open work groups in this project."
			footer={
				epics.data?.nextCursor ? (
					<Text as="p" role="caption" tone="secondary">
						{epics.data.total === undefined
							? `Showing the first ${formatCount(groups.length)} open work groups. `
							: `Showing ${formatCount(groups.length)} of ${formatCount(epics.data.total)} open work groups. `}
						<Link
							href={workHref({
								tab: "planned",
								plan: "groups",
								project: projectId,
							})}
						>
							View all work groups in this project
						</Link>
					</Text>
				) : null
			}
		>
			{epics.isPending ? (
				<li>
					<WorkListSkeleton rows={2} label="Loading work groups" />
				</li>
			) : (
				groups.map((epic) => (
					<li
						key={epic.id}
						className="flex min-w-0 flex-wrap items-center justify-between gap-3"
					>
						<Link
							variant="record"
							href={`/work/cases/${epic.id}`}
							className="tap-target-y type-tedix-body wrap-anywhere"
						>
							{epic.title}
						</Link>
						<div className="flex min-w-0 flex-wrap items-center gap-2">
							<Badge variant="outline">
								{WORK_STREAM_STAGE_LABELS[epic.stage]}
							</Badge>
							{epic.targetResolutionAt ? (
								<Text role="label" tone="secondary">
									Target date: {absoluteDate(epic.targetResolutionAt)}
								</Text>
							) : null}
						</div>
					</li>
				))
			)}
		</SectionCollection>
	);
}
