import { useQuery } from "@tanstack/react-query";
import type {
	RepeatRun,
	RepeatRunPage,
} from "@tedix/api-contract/schemas/work-item-detail";
import { DetailUnavailable } from "@/components/detail-unavailable";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import {
	repeatRunsQueryOptions,
	type WorkFactoryCursor,
} from "@/lib/query-options/work-detail";
import { workCalendarDay, workDate } from "@/lib/work-detail";
import { useCursorPaging } from "./work-operations-hooks";

function runState(run: RepeatRun, paused: boolean): string {
	switch (run.disposition) {
		case "completed":
			return run.completedAt ? `Done ${workDate(run.completedAt)}` : "Done";
		case "cancelled":
			return "Cancelled";
		case "accepted":
			if (run.handedInAt) return "Waiting for a decision on its result";
			if (run.startFailure) return "Could not start";
			return paused ? "Next run, paused" : "Next run";
		default:
			return "Not accepted yet";
	}
}

/** Every run of a task a tedi repeats, each a task that opens with its result. */
export function RepeatRuns({
	newest,
	currentId,
	paused,
}: {
	/** The page that came with the task. */
	newest: RepeatRunPage;
	currentId: string;
	paused: boolean;
}) {
	const paging = useCursorPaging<WorkFactoryCursor>();
	const older = useQuery(repeatRunsQueryOptions(currentId, paging.cursor));
	const page = paging.hasPrevious ? older.data : newest;
	const nextCursor = page?.nextCursor;
	return (
		<PageSection aria-label="All runs of this task">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>All runs of this task</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			{!page && older.isError ? (
				<DetailUnavailable
					resource="Older runs"
					error={older.error}
					onRetry={() => older.refetch()}
					retrying={older.isFetching}
				/>
			) : null}
			{!page && !older.isError ? <Skeleton className="h-16" /> : null}
			<ul className="grid gap-2" hidden={!page}>
				{page?.runs.map((run) => {
					const day = workCalendarDay(run.dueDate ?? run.completedAt);
					const name = day ? workDate(day) : "Without a date";
					return (
						<li
							key={run.id}
							className="flex flex-wrap items-baseline gap-x-3 gap-y-1"
						>
							{run.id === currentId ? (
								<Text as="span" weight="medium" aria-current="page">
									{name}
								</Text>
							) : (
								<Link
									variant="record"
									className="tap-target-y"
									href={`/work/items/${run.id}`}
								>
									{name}
								</Link>
							)}
							<Text as="span" tone="secondary">
								{runState(run, paused)}
								{run.id === currentId ? " · this task" : ""}
							</Text>
						</li>
					);
				})}
			</ul>
			{paging.hasPrevious || nextCursor ? (
				<div className="flex flex-wrap gap-2">
					<Button
						size="sm"
						variant="outline"
						disabled={!nextCursor}
						onClick={() => nextCursor && paging.next(nextCursor)}
					>
						Show older runs
					</Button>
					<Button
						size="sm"
						variant="outline"
						disabled={!paging.hasPrevious}
						onClick={paging.previous}
					>
						Show newer runs
					</Button>
				</div>
			) : null}
		</PageSection>
	);
}
