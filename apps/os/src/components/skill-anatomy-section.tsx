import { useQuery } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type { SkillRunSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { useMemo } from "react";
import { Badge } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { deriveSkillAnatomy } from "@/lib/skill-anatomy";
import {
	type RecordedStepEvidence,
	recordedStepsByName,
} from "@/lib/skill-anatomy-evidence";
import type { SkillAnatomyStep } from "@/lib/skill-anatomy-step";
import { workflowRunInspectQueryOptions } from "@/lib/query-options/runs";
import { formatDurationMs } from "@/lib/time";

const TERMINAL = new Set(["completed", "failed", "canceled"]);

const KIND_LABEL: Record<SkillAnatomyStep["kind"], string> = {
	action: "Step",
	sleep: "Pause",
	sleep_until: "Pause until a time",
	wait: "Waits",
	operation: "Helper",
	instruction: "Instruction",
};

const KIND_SENTENCE: Record<SkillAnatomyStep["kind"], string> = {
	action:
		"One piece of work. If it fails, Tedix tries it again, and its result is kept.",
	sleep: "A pause. The run continues after the delay.",
	sleep_until: "A pause until a set time.",
	wait: "Waits for something to happen, such as an approval or a reply, before continuing.",
	operation: "A built-in helper the code uses between steps.",
	instruction: "A written step the assistant follows.",
};

function runHref(runId: string) {
	return `/work/runs/${runId}`;
}

/** The newest finished run — the closest thing to "what it did last time". */
function evidenceRun(runs: readonly SkillRunSummary[]) {
	return (
		runs.find((run) => run.status === "completed") ??
		runs.find((run) => TERMINAL.has(run.status)) ??
		null
	);
}

function StepFacts({ step }: { step: SkillAnatomyStep }) {
	const facts: string[] = [];
	facts.push(`${step.sourcePath}, line ${step.line}`);
	if (step.timeout) facts.push(`stops after ${step.timeout}`);
	if (step.retryLimit != null)
		facts.push(
			step.retryLimit <= 0
				? "not tried again"
				: `tried again up to ${step.retryLimit} times`,
		);
	if (step.eventType) facts.push(`waits for “${step.eventType}”`);
	if (step.sleepDuration) facts.push(`for ${step.sleepDuration}`);
	if (step.hasRollback) facts.push("can undo its work if the run fails");
	if (step.sensitiveOutput) facts.push("its result is kept private");
	if (step.nameExpression) facts.push(`name from ${step.nameExpression}`);
	return (
		<Text role="label" tone="mono-secondary" className="m-0 wrap-anywhere">
			{facts.join(" · ")}
		</Text>
	);
}

function StepEvidence({
	step,
	recorded,
	run,
	loading,
}: {
	step: SkillAnatomyStep;
	recorded: RecordedStepEvidence | undefined;
	run: SkillRunSummary | null;
	loading: boolean;
}) {
	if (step.dynamicName)
		return (
			<Text role="label" tone="secondary" className="m-0">
				This step gets its name while the skill runs, so a run lists it under
				that name.{" "}
				{run ? (
					<Link href={runHref(run.id)}>Open the latest run</Link>
				) : (
					"This skill has not run yet."
				)}
			</Text>
		);
	if (loading)
		return (
			<Text role="label" tone="secondary" className="m-0">
				Reading the latest run…
			</Text>
		);
	if (recorded && run)
		return (
			<Text role="label" tone="secondary" className="m-0">
				Ran {recorded.records > 1 ? `${recorded.records} times ` : ""}in the
				latest run
				{recorded.durationMs
					? `, took ${formatDurationMs(recorded.durationMs)}`
					: ""}
				{recorded.outcome === "failure"
					? ", and failed"
					: recorded.outcome === "pending"
						? ", and is still running"
						: ""}
				. <Link href={runHref(run.id)}>Open the run</Link>
			</Text>
		);
	if (run)
		return (
			<Text role="label" tone="secondary" className="m-0">
				Did not run in the latest run. It may have been skipped, or it got a
				different name while the skill ran.{" "}
				<Link href={runHref(run.id)}>Open the run</Link>
			</Text>
		);
	return (
		<Text role="label" tone="secondary" className="m-0">
			This skill has not run yet.
		</Text>
	);
}

function AnatomyStepRow({
	step,
	index,
	recorded,
	run,
	loading,
}: {
	step: SkillAnatomyStep;
	index: number;
	recorded: RecordedStepEvidence | undefined;
	run: SkillRunSummary | null;
	loading: boolean;
}) {
	return (
		<li className="min-w-0">
			<Collapsible>
				<CollapsibleDefaultTrigger className="w-full">
					<span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
						<Text
							as="span"
							role="label"
							tone="secondary"
							className="tabular-nums"
						>
							{index + 1}.
						</Text>
						<Text
							as="span"
							role="control"
							tone={
								step.nameExpression
									? "default"
									: step.dynamicName
										? "mono-secondary"
										: "mono"
							}
							className="min-w-0 wrap-anywhere"
						>
							{step.label}
						</Text>
						<Badge variant="secondary">{KIND_LABEL[step.kind]}</Badge>
						{step.dynamicName ? (
							<Badge variant="outline">named during the run</Badge>
						) : null}
						{step.repeated ? <Badge variant="outline">repeats</Badge> : null}
						{step.conditional ? (
							<Badge variant="outline">only sometimes</Badge>
						) : null}
						{step.parallel ? (
							<Badge variant="outline">at the same time</Badge>
						) : null}
					</span>
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent keepMounted>
					<div className="grid min-w-0 gap-2 px-2 pt-1 pb-2">
						<Text role="body" tone="secondary" className="m-0">
							{step.detail ?? KIND_SENTENCE[step.kind]}
						</Text>
						<StepFacts step={step} />
						{step.toolCalls.length > 0 ? (
							<Text role="label" tone="secondary" className="m-0">
								Uses these tools: {step.toolCalls.join(", ")}.
							</Text>
						) : null}
						{step.usesModel ? (
							<Text role="label" tone="secondary" className="m-0">
								Asks an AI model to think in this step.
							</Text>
						) : null}
						{step.usesNetwork ? (
							<Text role="label" tone="secondary" className="m-0">
								Contacts a website or an outside service.
							</Text>
						) : null}
						<StepEvidence
							step={step}
							recorded={recorded}
							run={run}
							loading={loading}
						/>
					</div>
				</CollapsibleDefaultContent>
			</Collapsible>
		</li>
	);
}

/**
 * What a run of this skill does, step by step — read from the saved revision.
 * Read-only: it describes declared structure and recorded evidence, it never
 * executes or approximates a run.
 */
export function SkillAnatomySection({
	skill,
	runs,
}: {
	skill: SkillEntry;
	runs: readonly SkillRunSummary[];
}) {
	const anatomy = useMemo(() => deriveSkillAnatomy(skill), [skill]);
	const evidence = evidenceRun(runs);
	const inspect = useQuery({
		...workflowRunInspectQueryOptions(evidence?.id ?? ""),
		enabled: anatomy.mode === "workflow" && Boolean(evidence),
		retry: false,
	});
	const recorded = useMemo(
		() =>
			inspect.data
				? recordedStepsByName(
						inspect.data.steps.filter((step) => step.kind !== "tool_call"),
					)
				: null,
		[inspect.data],
	);
	const evidenceUnavailable = Boolean(evidence) && inspect.isError;
	return (
		<PageSection aria-labelledby="skill-anatomy-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="skill-anatomy-title">
						What this skill does, step by step
					</SectionTitle>
					<SectionDescription>
						{anatomy.mode === "workflow"
							? "Read from the skill's saved code. Select a step to see its details."
							: "Read from the skill's saved instructions. Select a step to see its details."}
					</SectionDescription>
				</SectionHeading>
				<Badge variant="secondary" className="self-start">
					{anatomy.mode === "workflow"
						? "Runs as code"
						: "Written instructions"}
				</Badge>
			</SectionHeader>
			{anatomy.steps.length > 0 ? (
				<ol className="m-0 grid min-w-0 list-none gap-0.5 p-0">
					{anatomy.steps.map((step, index) => (
						<AnatomyStepRow
							key={step.id}
							step={step}
							index={index}
							recorded={step.name ? recorded?.get(step.name) : undefined}
							run={evidence}
							loading={inspect.isPending && Boolean(evidence)}
						/>
					))}
				</ol>
			) : (
				<Text role="body" tone="secondary" className="m-0">
					This skill lists no steps. Each run decides its own order.
				</Text>
			)}
			<div className="grid min-w-0 gap-1">
				<Text as="h3" role="label" className="m-0">
					Result
				</Text>
				<Text role="body" tone="secondary" className="m-0">
					{anatomy.mode === "workflow"
						? "Whatever the code returns is saved as the result of the run."
						: "The assistant reports what it made. The skill does not say what the result must be."}{" "}
					{evidence?.hasResult ? (
						<Link href={runHref(evidence.id)}>
							See the result of the latest run
						</Link>
					) : null}
				</Text>
			</div>
			<ul className="m-0 grid min-w-0 list-none gap-1 p-0">
				{anatomy.notes.map((note) => (
					<li key={note}>
						<Text role="label" tone="secondary" className="m-0">
							{note}
						</Text>
					</li>
				))}
				{evidenceUnavailable ? (
					<li>
						<Text role="label" tone="secondary" className="m-0">
							Could not read the latest run. The steps above come from the skill
							itself.
						</Text>
					</li>
				) : null}
			</ul>
			<div className="-ms-2 flex flex-wrap items-center gap-1">
				{evidence ? (
					<Link variant="navigation" href={runHref(evidence.id)}>
						Open the latest run
					</Link>
				) : null}
				<Link variant="navigation" href={`/skills/${skill.id}/runs`}>
					{runs.length > 0 ? "See all runs" : "Runs"}
				</Link>
			</div>
		</PageSection>
	);
}
