import { useQuery } from "@tanstack/react-query";
import type { SkillRun } from "@tedix/api-contract/schemas/skill-run-schemas";
import type {
	SkillWorkflowStep,
	SkillWorkflowToolCall,
} from "@tedix/api-contract/schemas/skill-move-schemas";
import { CostChip } from "@/components/cost-chip";
import { Badge } from "@/components/kumo/badge";
import { Empty } from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { toolCallTarget } from "@/components/run-tool-call-target";
import type { osApi } from "@/lib/api";
import type { CostReading } from "@/lib/cost-reading";
import { workItemListQueryOptions } from "@/lib/query-options/work";
import { TONE_BADGE_VARIANTS } from "@/lib/status-tone";
import { formatDurationMs } from "@/lib/time";

type WorkItemRow = Pick<
	Awaited<ReturnType<typeof osApi.workItems.list>>["data"][number],
	"id" | "title" | "disposition" | "sourceIntentId"
>;

export type SkillRunFailedItem = Pick<WorkItemRow, "id" | "title">;

export type SkillRunStepLine = {
	key: string;
	step: SkillWorkflowStep;
	/** Tool names in call order, each once, with how often it was called. */
	tools: { name: string; calls: number }[];
};

const stepKey = (
	step: Pick<SkillWorkflowStep, "executionEpoch" | "name" | "count">,
	attempt: number | null | undefined,
) =>
	`${step.executionEpoch}\u0000${step.name}\u0000${step.count}\u0000${attempt ?? 1}`;

/**
 * One line per step attempt, with the tool calls recorded under that attempt
 * folded in by name. A call whose attempt record is missing (still running,
 * or an older runner) keeps its own line so nothing the run did is hidden.
 */
export function skillRunStepLines(
	steps: readonly SkillWorkflowStep[],
	toolCalls: readonly SkillWorkflowToolCall[],
): SkillRunStepLine[] {
	const lines: SkillRunStepLine[] = [];
	const attempts = new Map<string, SkillRunStepLine>();
	for (const step of steps) {
		if (step.kind === "tool_call") continue;
		const line = { key: step.path, step, tools: [] };
		lines.push(line);
		if (step.kind === "attempt")
			attempts.set(stepKey(step, step.attempt), line);
	}
	for (const call of toolCalls) {
		const name = toolCallTarget(call);
		const line = attempts.get(stepKey(call, call.attempt));
		if (!line) {
			lines.push({ key: call.path, step: call, tools: [{ name, calls: 1 }] });
			continue;
		}
		const tool = line.tools.find((entry) => entry.name === name);
		if (tool) tool.calls += 1;
		else line.tools.push({ name, calls: 1 });
	}
	return lines;
}

const STEP_STATUS: Record<
	string,
	{ label: string; tone: keyof typeof TONE_BADGE_VARIANTS }
> = {
	succeeded: { label: "Succeeded", tone: "done" },
	resolved: { label: "Resolved", tone: "done" },
	success: { label: "Succeeded", tone: "done" },
	failed: { label: "Failed", tone: "blocked" },
	failure: { label: "Failed", tone: "blocked" },
	started: { label: "Running", tone: "active" },
	waiting: { label: "Waiting", tone: "active" },
	pending: { label: "Running", tone: "active" },
};

const failedStep = (step: SkillWorkflowStep) =>
	step.outcome === "failure" || step.status === "failed";

/**
 * The skill's one open "Skill run failed" item. The alert is keyed on
 * `skill-run-failed:<skillId>`, then `…:after:<closed item>`, so a closed item for the same skill or an
 * item for another skill is never the one to link.
 */
function openSkillRunFailedItem(
	rows: readonly WorkItemRow[],
	skillId: string,
): SkillRunFailedItem | null {
	const item = rows.find(
		(row) =>
			row.sourceIntentId?.split(":after:")[0] ===
				`skill-run-failed:${skillId}` &&
			row.disposition !== "completed" &&
			row.disposition !== "cancelled",
	);
	return item ? { id: item.id, title: item.title } : null;
}

/** Reads the failed run's open alert item; nothing when the run did not fail. */
export function useSkillRunFailedItem(
	run: Pick<SkillRun, "status" | "skillId" | "tediId">,
): SkillRunFailedItem | null {
	const items = useQuery({
		...workItemListQueryOptions({
			workKind: "incident",
			titleContains: "Skill run failed",
			accountableOwnerId: run.tediId,
			excludeDisposition: "completed",
			limit: 50,
		}),
		enabled: run.status === "failed",
		retry: false,
	});
	return items.data
		? openSkillRunFailedItem(items.data.data, run.skillId)
		: null;
}

export function SkillRunStepsSection({
	steps,
	toolCalls,
	wallMs,
	cost,
	failureItem,
}: {
	steps: readonly SkillWorkflowStep[];
	toolCalls: readonly SkillWorkflowToolCall[];
	/** The run's wall-clock time, when recorded. */
	wallMs?: number | null;
	cost: CostReading;
	failureItem: SkillRunFailedItem | null;
}) {
	const lines = skillRunStepLines(steps, toolCalls);
	const failingKey = lines.findLast((line) => failedStep(line.step))?.key;
	const took = formatDurationMs(wallMs);
	return (
		<PageSection aria-labelledby="skill-run-steps-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="skill-run-steps-title">Steps</SectionTitle>
					<SectionDescription>
						Each step in the order it ran: how it ended, the tools it called and
						how long it took.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<Text
				as="p"
				role="label"
				tone="secondary"
				className="m-0 flex flex-wrap items-center gap-2 tabular-nums"
			>
				<span>
					{lines.length} {lines.length === 1 ? "step" : "steps"} ·{" "}
					{toolCalls.length}{" "}
					{toolCalls.length === 1 ? "tool call" : "tool calls"}
					{took ? ` · took ${took}` : ""} · cost
				</span>
				<CostChip reading={cost} subject="Ledger cost attributed to this run" />
			</Text>
			{failureItem && !failingKey ? (
				<Text as="p" role="label" tone="secondary" className="m-0">
					Tracked in{" "}
					<Link href={`/work/items/${failureItem.id}`}>
						{failureItem.title}
					</Link>
				</Text>
			) : null}
			{lines.length === 0 ? (
				<Empty
					appearance="inline"
					title="No steps recorded"
					description="This run has not recorded any steps."
				/>
			) : (
				<Table scrollLabel="Run steps" mobileLayout="stacked">
					<TableHeader>
						<TableRow>
							<TableHead scope="col">Step</TableHead>
							<TableHead scope="col">Status</TableHead>
							<TableHead scope="col">Tools called</TableHead>
							<TableHead scope="col">Duration</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{lines.map(({ key, step, tools }) => {
							const status =
								STEP_STATUS[step.status ?? step.outcome] ??
								STEP_STATUS.pending!;
							return (
								<TableRow key={key} data-step-outcome={step.outcome}>
									<TableCell label="Step" className="wrap-anywhere">
										<Text as="strong" role="body" tone="strong" weight="medium">
											{step.name}
										</Text>
										{step.attempt != null && step.attempt > 1 ? (
											<Text role="label" tone="secondary">
												Try {step.attempt}
											</Text>
										) : null}
									</TableCell>
									<TableCell label="Status">
										<Badge
											variant={TONE_BADGE_VARIANTS[status.tone]}
											data-tone={status.tone}
										>
											{status.label}
										</Badge>
										{key === failingKey && failureItem ? (
											<Text role="label" tone="secondary">
												Tracked in{" "}
												<Link href={`/work/items/${failureItem.id}`}>
													{failureItem.title}
												</Link>
											</Text>
										) : null}
									</TableCell>
									<TableCell label="Tools called" className="wrap-anywhere">
										{tools.length > 0 ? (
											tools
												.map((tool) =>
													tool.calls > 1
														? `${tool.name} ×${tool.calls}`
														: tool.name,
												)
												.join(", ")
										) : (
											<Text as="span" tone="secondary">
												None
											</Text>
										)}
									</TableCell>
									<TableCell label="Duration" className="tabular-nums">
										{formatDurationMs(step.durationMs) ?? "—"}
									</TableCell>
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			)}
		</PageSection>
	);
}
