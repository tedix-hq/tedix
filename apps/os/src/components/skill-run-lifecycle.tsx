import { useQuery } from "@tanstack/react-query";
import type { SkillWorkflowStep } from "@tedix/api-contract/schemas/skill-move-schemas";
import { Button } from "@/components/kumo/button";
import { LoadError } from "@/components/kumo/alert";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { workflowStepRecordsQueryOptions } from "@/lib/query-options/runs";

/** Pause is offered while the run is running, Resume while it is paused. */
export function SkillRunPauseResume({
	status,
	pending,
	onPause,
	onResume,
}: {
	status: string;
	pending: boolean;
	onPause: () => void;
	onResume: () => void;
}) {
	if (status === "running")
		return (
			<Button variant="outline" disabled={pending} onClick={onPause}>
				Pause
			</Button>
		);
	if (status === "paused")
		return (
			<Button variant="outline" disabled={pending} onClick={onResume}>
				Resume
			</Button>
		);
	return null;
}

const STEP_KIND_LABELS: Record<SkillWorkflowStep["kind"], string> = {
	attempt: "Attempt",
	rollback: "Rollback",
	tool_call: "Tool call",
	sleep: "Sleep",
	sleep_until: "Sleep until",
	wait_for_event: "Wait for event",
	other: "Other",
};

const STEP_STATUS_LABELS: Record<
	NonNullable<SkillWorkflowStep["status"]>,
	string
> = {
	started: "Started",
	succeeded: "Succeeded",
	failed: "Failed",
	waiting: "Waiting",
	resolved: "Resolved",
};

function SkillRunStepRecordsList({
	steps,
}: {
	steps: readonly SkillWorkflowStep[];
}) {
	if (steps.length === 0)
		return (
			<Text as="p" tone="secondary" className="m-0">
				No step records yet.
			</Text>
		);
	return (
		<ul aria-label="Step records" className="m-0 grid list-none gap-1 p-0">
			{steps.map((step) => (
				<li key={step.path}>
					<Text as="span">{step.name}</Text>{" "}
					<Text as="span" tone="secondary">
						{STEP_KIND_LABELS[step.kind]}
						{step.status ? ` · ${STEP_STATUS_LABELS[step.status]}` : ""}
					</Text>
				</li>
			))}
		</ul>
	);
}

export function SkillRunStepRecordsSection({ runId }: { runId: string }) {
	const records = useQuery({
		...workflowStepRecordsQueryOptions(runId),
		retry: false,
	});
	return (
		<PageSection aria-labelledby="skill-run-step-records-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="skill-run-step-records-title">
						Step records
					</SectionTitle>
					<SectionDescription>
						Every recorded step, retry, rollback, sleep and wait for this run.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{records.isPending ? (
				<Skeleton className="h-14" aria-label="Loading step records" />
			) : records.isError ? (
				<LoadError
					title="The step records could not be loaded"
					error={records.error}
					onRetry={() => records.refetch()}
					retrying={records.isFetching}
				/>
			) : (
				<SkillRunStepRecordsList steps={records.data.steps} />
			)}
		</PageSection>
	);
}
