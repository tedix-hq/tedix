import { useQuery } from "@tanstack/react-query";
import { Link as RouterLink } from "@tanstack/react-router";
import type { SkillRunSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { useState } from "react";
import { RunStatusChip } from "@/components/activity-runs";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { SkillRunDiagnostics } from "@/components/skill-run-diagnostics";
import {
	skillRunsQueryOptions,
	skillRunStatusQueryOptions,
} from "@/lib/query-options/skills";
import { inputLabel } from "@/lib/skill-anatomy-labels";
import {
	SKILL_RUN_TRIGGER_LABELS,
	skillRunResultLine,
} from "@/lib/skill-runs-search";
import {
	absoluteTime,
	formatDurationBetween,
	normalizeD1Timestamp,
	relativeTime,
} from "@/lib/time";

const RECENT_RUNS = 5;

function valueText(value: unknown): string {
	if (typeof value === "string") return value;
	return JSON.stringify(value);
}

/** What a run was given and what it produced, read when the row is opened. */
function RunInputsOutputs({ run }: { run: SkillRunSummary }) {
	const status = useQuery(skillRunStatusQueryOptions(run.id));
	if (status.isPending)
		return (
			<Text role="label" tone="secondary">
				Reading this run…
			</Text>
		);
	if (status.isError || !status.data)
		return (
			<div className="flex flex-wrap items-center gap-2" role="status">
				<Text as="span" role="label" tone="secondary">
					Could not read this run's details.
				</Text>
				<Button
					variant="outline"
					size="sm"
					disabled={status.isFetching}
					onClick={() => void status.refetch()}
				>
					Retry
				</Button>
			</div>
		);
	const params = Object.entries(status.data.params ?? {});
	const result = status.data.result;
	return (
		<div className="grid min-w-0 gap-3">
			<div className="grid gap-1">
				<Text as="strong" role="label">
					Given
				</Text>
				{params.length > 0 ? (
					<ul className="m-0 grid list-none gap-0.5 p-0">
						{params.map(([name, value]) => (
							<li key={name} className="min-w-0 wrap-anywhere">
								<Text as="span" role="body" tone="secondary">
									{inputLabel(name)}:{" "}
								</Text>
								<Text as="span" role="body">
									{valueText(value)}
								</Text>
							</li>
						))}
					</ul>
				) : (
					<Text role="body" tone="secondary" className="m-0">
						Nothing was given.
					</Text>
				)}
			</div>
			<div className="grid gap-1">
				<Text as="strong" role="label">
					Produced
				</Text>
				<Text role="body" tone="secondary" className="m-0 wrap-anywhere">
					{run.resultSummary?.trim() ||
						(result == null
							? "No result was recorded."
							: "A result was recorded; see technical details.")}
				</Text>
			</div>
			{result != null ? (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Technical details
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<pre className="m-0 max-h-64 overflow-auto px-2 pt-1 pb-2 text-kumo-subtle type-tedix-control whitespace-pre-wrap break-words">
							{JSON.stringify(result, null, 2)}
						</pre>
					</CollapsibleDefaultContent>
				</Collapsible>
			) : null}
		</div>
	);
}

function RecentRunRow({ run }: { run: SkillRunSummary }) {
	const [open, setOpen] = useState(false);
	const result = skillRunResultLine(run, new Date());
	const started = run.startedAt ? normalizeD1Timestamp(run.startedAt) : null;
	const duration = formatDurationBetween(run.startedAt, run.completedAt);
	return (
		<li data-run-id={run.id} className="grid min-w-0 gap-1 px-4 py-3">
			<span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
				<RouterLink
					to="/work/runs/$runId"
					params={{ runId: run.id }}
					className="inline-flex min-h-11 items-center"
				>
					<RunStatusChip status={run.status} />
				</RouterLink>
				<Text as="span" role="label" tone="secondary">
					{run.trigger ? SKILL_RUN_TRIGGER_LABELS[run.trigger] : "Not recorded"}
					{started ? " · " : ""}
					{started ? (
						<time dateTime={run.startedAt!} title={absoluteTime(started)}>
							{relativeTime(started)}
						</time>
					) : null}
					{duration ? ` · ${duration}` : ""}
				</Text>
			</span>
			{result ? (
				<Text
					role="body"
					tone={result.tone}
					className="m-0 line-clamp-2 break-words"
					title={result.text}
				>
					{result.text}
				</Text>
			) : null}
			{run.status === "failed" && run.errorPreview ? (
				<SkillRunDiagnostics error={run.errorPreview} />
			) : null}
			<Collapsible open={open} onOpenChange={setOpen}>
				<CollapsibleDefaultTrigger>
					Inputs and outputs
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					{open ? (
						<div className="px-2 pt-1 pb-2">
							<RunInputsOutputs run={run} />
						</div>
					) : null}
				</CollapsibleDefaultContent>
			</Collapsible>
		</li>
	);
}

export function SkillRecentRuns({ skillId }: { skillId: string }) {
	const runs = useQuery(skillRunsQueryOptions(skillId, undefined, RECENT_RUNS));
	const rows = (runs.data?.runs ?? []).slice(0, RECENT_RUNS);
	return (
		<PageSection aria-labelledby="skill-recent-runs-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="skill-recent-runs-title">Recent runs</SectionTitle>
				</SectionHeading>
				<Button
					variant="ghost"
					size="sm"
					render={
						<RouterLink to="/skills/$skillId/runs" params={{ skillId }} />
					}
				>
					View all runs
				</Button>
			</SectionHeader>
			<ListState
				query={runs}
				label="runs"
				isEmpty={rows.length === 0}
				empty={
					<ListEmpty
						title="No runs yet"
						description="This skill has not run. Start it, or give it a schedule, and its runs appear here."
					/>
				}
			>
				<ul
					aria-label="Recent runs"
					className="m-0 grid list-none divide-y divide-kumo-line border-kumo-line border-y p-0"
				>
					{rows.map((run) => (
						<RecentRunRow key={run.id} run={run} />
					))}
				</ul>
			</ListState>
		</PageSection>
	);
}
