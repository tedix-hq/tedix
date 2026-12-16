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
import { workCaseListQueryOptions } from "@/lib/query-options/work";
import { absoluteDate } from "@/lib/time";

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
	return (
		<SectionCollection
			title="Open work groups"
			description="Bigger pieces of work in this project that are not closed yet."
			empty="No open work groups in this project."
		>
			{epics.isPending ? (
				<li>
					<WorkListSkeleton rows={2} label="Loading work groups" />
				</li>
			) : (
				(epics.data?.data ?? []).map((epic) => (
					<li
						key={epic.id}
						className="flex min-w-0 flex-wrap items-center justify-between gap-3"
					>
						<Link variant="record" href={`/work/cases/${epic.id}`}>
							{epic.title}
						</Link>
						<div className="flex min-w-0 flex-wrap items-center gap-2">
							<Badge variant="outline">
								{WORK_STREAM_STAGE_LABELS[epic.stage]}
							</Badge>
							<Text role="label" tone="secondary">
								Target date:{" "}
								{epic.targetResolutionAt
									? absoluteDate(epic.targetResolutionAt)
									: "Not set"}
							</Text>
						</div>
					</li>
				))
			)}
		</SectionCollection>
	);
}
