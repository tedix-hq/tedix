import {
	CaretRight,
	Check,
	Code,
	Eye,
	Lightbulb,
	PencilSimple,
	Wrench,
} from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { nameFiles } from "@/lib/workspace-chat-selectors";
import { type ChatApproval, type ChatStep } from "@/lib/workspace-chat-state";
import {
	StepDetail,
	stepError,
	stepHasDetail,
} from "@/components/workspace-chat-step-detail";
import { approvalBadge, approvalStatus } from "./workspace-chat-approval";

const STEP_ICON = {
	read: Eye,
	write: PencilSimple,
	code: Code,
	tool: Wrench,
	think: Lightbulb,
} as const;

/** One clause per kind of step: "read 3 items", "ran 1 script". */
const STEP_COUNT: Record<ChatStep["kind"], ((count: number) => string) | null> =
	{
		read: (count) => `read ${count} ${count === 1 ? "item" : "items"}`,
		write: (count) => `made ${count} ${count === 1 ? "change" : "changes"}`,
		code: (count) => `ran ${count} ${count === 1 ? "script" : "scripts"}`,
		tool: (count) => `used ${count} ${count === 1 ? "tool" : "tools"}`,
		think: () => "summarised the chat",
	};

/**
 * Summarize the work done; the expanded list keeps the individual calls. A
 * step that did not work counts as nothing done: when the last one failed
 * the line names it, and the trigger's "Failed" badge says how it ended.
 */
function stepsSummary(
	steps: readonly ChatStep[],
	failed: boolean,
	waiting: (step: ChatStep) => boolean,
	approvalTitle?: string,
): string {
	const failedStep = failed
		? steps.findLast((step) => step.status === "error")
		: undefined;
	const done = steps.filter((step) => step.status === "ok");
	const line = countSteps(done, waiting);
	if (failedStep)
		return line ? `${line} · ${failedStep.label}` : failedStep.label;
	if (!line)
		return (
			approvalTitle ??
			(steps.length === 1 ? steps[0]!.label : `${steps.length} steps`)
		);
	return line;
}

const fileNames = (steps: readonly ChatStep[]) => [
	...new Set(steps.flatMap((step) => step.file ?? [])),
];

/** Looking up what exists is not reading it, so it is not counted beside files. */
const isListing = (step: ChatStep) => /\.list/.test(step.tool ?? "");

/**
 * "Read budget.csv and notes.md, changed Trip budget", "Read 3 items, ran 1
 * script", or "" when no step counts.
 */
function countSteps(
	steps: readonly ChatStep[],
	waiting: (step: ChatStep) => boolean,
): string {
	const byKind = new Map<ChatStep["kind"], ChatStep[]>();
	const prepared = steps.filter(waiting).length;
	for (const step of steps) {
		// Writing the next script is the agent thinking, not a step of its own.
		if (step.kind === "code" && step.tool !== "run_code") continue;
		if (waiting(step)) continue;
		byKind.set(step.kind, [...(byKind.get(step.kind) ?? []), step]);
	}
	if (byKind.has("read") || byKind.has("write") || prepared)
		byKind.delete("code");
	const changed = fileNames(byKind.get("write") ?? []);
	const line = [
		...[...byKind].map(([kind, done]) => {
			if (kind !== "read" && kind !== "write")
				return STEP_COUNT[kind]?.(done.length);
			const files = fileNames(done);
			if (files.length === 0) return STEP_COUNT[kind]?.(done.length);
			// A file read to change it is named once, as changed.
			const shown =
				kind === "write"
					? files
					: files.filter((file) => !changed.includes(file));
			const others = done.filter(
				(step) => !step.file && !isListing(step),
			).length;
			if (shown.length === 0) return others ? STEP_COUNT[kind]?.(others) : null;
			return `${kind === "read" ? "read" : "changed"} ${nameFiles(shown, others)}`;
		}),
		prepared
			? `prepared ${prepared} ${prepared === 1 ? "change" : "changes"}`
			: "",
	]
		.filter(Boolean)
		.join(", ");
	return line.charAt(0).toUpperCase() + line.slice(1);
}

/**
 * What a working turn is doing now: the files being read, else the current
 * step. Between steps it keeps saying what was done so far, so a file that
 * was read in an instant can still be seen.
 */
function liveSummary(
	steps: readonly ChatStep[],
	waiting: (step: ChatStep) => boolean,
	/** A script pauses at a call that needs approval until it is decided. */
	paused: boolean,
): string {
	const running = steps.filter((step) => step.status === "running");
	const acting = running.filter((step) => step.kind !== "code");
	if (paused && !acting.length) return "Waiting for your approval";
	const files = fileNames(acting);
	if (
		files.length > 1 &&
		acting.every((step) => step.file && step.label.startsWith("Reading "))
	)
		return `Reading ${nameFiles(files)}`;
	const done = steps.filter(
		(step) => step.status === "ok" && step.kind !== "code" && !isListing(step),
	);
	return (
		acting.at(-1)?.label ||
		countSteps(done, waiting) ||
		(running.some(opensFiles) && "Opening the workspace's files") ||
		running.at(-1)?.label ||
		"Working"
	);
}

/** A script takes a moment to start; its code already shows it wants files. */
function opensFiles(step: ChatStep): boolean {
	const { code } = (step.input ?? {}) as { code?: unknown };
	return (
		step.kind === "code" &&
		typeof code === "string" &&
		/\b(?:outputs|documents|sheets|presentations)\.\w+\(/.test(code)
	);
}

/**
 * The steps of one turn folded into one line. Only the person's click opens
 * the list, never a running, failed or waiting step. While the turn works,
 * the line names the current step and its file.
 */
export function Activity({
	steps: recordedSteps,
	approvals,
	ranOn,
	hideFinished = false,
}: {
	steps: ChatStep[];
	approvals: ChatApproval[];
	/** The connected computer the code ran on, said inside the folded line. */
	ranOn: string | null;
	/** Leaves the line out, unless something in it needs the reader. */
	hideFinished?: boolean;
}) {
	const approvalByStep = new Map(
		approvals.map((approval) => [approval.stepId, approval] as const),
	);
	const merged = new Set<string>();
	// The ledger uses a second ID for the execution nested inside
	// an automatic request. Keep the request's row and its execution details.
	const steps = recordedSteps.flatMap((step, index) => {
		if (merged.has(step.stepId)) return [];
		const approval = approvalByStep.get(step.stepId);
		const decidedAt = approval?.decidedAt;
		if (!approval?.automatic || !decidedAt || !step.tool) return [step];
		const input = JSON.stringify(step.input);
		const outcome = recordedSteps
			.slice(index + 1)
			.find(
				(candidate) =>
					!approvalByStep.has(candidate.stepId) &&
					!merged.has(candidate.stepId) &&
					candidate.tool === step.tool &&
					candidate.startedAt >= decidedAt &&
					(!step.finishedAt ||
						(candidate.finishedAt &&
							candidate.finishedAt <= step.finishedAt)) &&
					JSON.stringify(candidate.input) === input,
			);
		if (!outcome) return [step];
		merged.add(outcome.stepId);
		return [{ ...outcome, stepId: step.stepId, startedAt: step.startedAt }];
	});
	const refused = (step: ChatStep) => {
		const recorded = step.detail ?? step.error;
		return (
			recorded?.startsWith("Approval required") ||
			recorded?.includes("approval_pending")
		);
	};
	const held = (step: ChatStep) =>
		approvals.find((approval) => approval.stepId === step.stepId) ??
		(refused(step) ? approvals.at(-1) : undefined);
	const live = steps.some((step) => step.status === "running");
	const errored = (step: ChatStep) =>
		!held(step) && !refused(step) && step.status === "error";
	// A step that went wrong and was followed by one that worked is a retry,
	// not a failed reply: only an unrecovered last step or a failed change is.
	const failed =
		steps.some((step) => held(step)?.execution?.status === "failed") ||
		(steps.length > 0 && errored(steps.at(-1)!));
	const retried = failed ? 0 : steps.filter(errored).length;
	const approval = approvals.at(-1);
	// A staged change is on the review card; nothing was changed yet.
	const waiting = (step: ChatStep) => {
		const request = approvalByStep.get(step.stepId);
		return (
			step.prepared || (Boolean(request?.staged) && request?.decision === null)
		);
	};
	if (
		hideFinished &&
		!live &&
		!failed &&
		!steps.some((step) => step.status === "unknown" || refused(step)) &&
		approvals.every((request) => request.decision !== null)
	)
		return null;
	const summary = live
		? liveSummary(
				steps,
				waiting,
				approvals.some((request) => !request.staged && !request.decision),
			)
		: stepsSummary(steps, failed, waiting, approval?.title);
	return (
		<Collapsible className="workspace-chat-activity" data-live={live}>
			<CollapsibleTrigger className="workspace-chat-activity-summary">
				<span className="line-clamp-2 break-words">{summary}</span>
				<CaretRight aria-hidden className="workspace-chat-caret" />
				{steps.some((step) => step.status === "unknown") ? (
					<Badge variant="warning">Result unknown</Badge>
				) : failed ? (
					<Badge
						variant="secondary"
						title="The last step did not work. Open this line to see which one and why."
					>
						Last step failed
					</Badge>
				) : approval && (approval.decision || approval.execution) ? (
					<Badge variant={approvalBadge(approval)}>
						{approvalStatus(approval)}
					</Badge>
				) : retried > 0 ? (
					<Badge
						variant="secondary"
						title="These steps went wrong and the agent went on another way. Open this line to see them."
					>
						{retried === 1 ? "1 step retried" : `${retried} steps retried`}
					</Badge>
				) : null}
			</CollapsibleTrigger>
			<CollapsibleContent>
				{ranOn ? (
					<Text
						role="control"
						tone="secondary"
						className="workspace-chat-ran-on"
					>
						Ran on {ranOn}
					</Text>
				) : null}
				<ol className="workspace-chat-steps">
					{steps.map((step) => {
						const Icon = STEP_ICON[step.kind] ?? Wrench;
						const approval = held(step);
						const approvalLabel = approval
							? approvalStatus(approval)
							: refused(step)
								? "Waiting for approval"
								: null;
						const reason = approvalLabel ? undefined : stepError(step).plain;
						const row = (
							<div
								className="workspace-chat-step"
								data-status={approvalLabel ?? step.status}
								data-testid="workspace-chat-step"
							>
								<Icon aria-hidden />
								{stepHasDetail(step) ? (
									<CollapsibleTrigger className="workspace-chat-step-toggle">
										<span className="truncate">{step.label}</span>
									</CollapsibleTrigger>
								) : (
									<span className="truncate">{step.label}</span>
								)}
								{approvalLabel ? (
									<Badge
										variant={approval ? approvalBadge(approval) : "warning"}
									>
										{approvalLabel}
									</Badge>
								) : null}
								{!approvalLabel &&
								(step.status === "ok" || step.status === "unknown") &&
								step.summary ? (
									<Text as="span" role="label" tone="secondary">
										{step.summary}
									</Text>
								) : null}
								{!approvalLabel && step.status === "error" ? (
									<Text as="span" role="label" tone="secondary">
										Didn't work
									</Text>
								) : null}
								{approval?.execution?.status === "applied" ||
								(!approval && step.status === "ok") ? (
									<Check aria-hidden />
								) : null}
							</div>
						);
						const reasonLine = reason ? (
							<Text role="caption" className="workspace-chat-step-reason">
								{reason}
							</Text>
						) : null;
						return (
							<li key={step.stepId}>
								{stepHasDetail(step) ? (
									<Collapsible>
										{row}
										{reasonLine}
										<CollapsibleContent>
											<StepDetail step={step} />
										</CollapsibleContent>
									</Collapsible>
								) : (
									<>
										{row}
										{reasonLine}
									</>
								)}
							</li>
						);
					})}
				</ol>
			</CollapsibleContent>
		</Collapsible>
	);
}
