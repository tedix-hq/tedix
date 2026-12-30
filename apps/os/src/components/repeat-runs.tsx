import type { RepeatRun } from "@tedix/api-contract/schemas/work-item-detail";
import { Link } from "@/components/kumo/link";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { workCalendarDay, workDate } from "@/lib/work-detail";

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
	runs,
	currentId,
	paused,
}: {
	runs: readonly RepeatRun[];
	currentId: string;
	paused: boolean;
}) {
	return (
		<PageSection aria-label="All runs of this task">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>All runs of this task</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			<ul className="grid gap-2">
				{runs.map((run) => {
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
		</PageSection>
	);
}
