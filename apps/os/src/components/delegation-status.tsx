import { Check, TreeStructure, Warning, X } from "@phosphor-icons/react";
import { RunStatusChip } from "@/components/chat-cards";
import type { DelegationWork } from "@/components/chat-delegation-data";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { sentenceCase } from "@/lib/format";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

export const PROOF_VERDICT_VARIANTS: Record<string, BadgeVariant> = {
	verified: "success",
	proven: "success",
	passed: "success",
	unverified: "warning",
	partial: "warning",
	inconclusive: "warning",
	failed: "error",
	refuted: "error",
	rejected: "error",
};

const OUTCOME_COPY: Record<
	NonNullable<DelegationWork["outcome"]>,
	{ chip: string; verb: string }
> = {
	needs_you: { chip: "Needs you", verb: "needs you" },
	blocked: { chip: "Blocked", verb: "was blocked" },
	needs_follow_up: {
		chip: "Needs follow-up",
		verb: "finished, but the task needs follow-up",
	},
	task_failed: {
		chip: "Task not done",
		verb: "finished without completing the task",
	},
};

const STATUS_VERBS: Partial<Record<DelegationWork["status"], string>> = {
	completed: "finished",
	failed: "stopped with an error",
	canceled: "was stopped",
};

/** "Miles <verb>": the outcome first, then how the run itself ended. */
export function delegationVerb(work: DelegationWork): string {
	return work.outcome
		? OUTCOME_COPY[work.outcome].verb
		: (STATUS_VERBS[work.status] ?? sentenceCase(work.status).toLowerCase());
}

/** What the run recorded as missing, as a sentence start; null when unrecorded. */
export function delegationOutcomeDetail(work: DelegationWork): string | null {
	const detail = sanitizeUntrustedText(work.outcomeDetail ?? "").trim();
	return detail ? detail[0]!.toUpperCase() + detail.slice(1) : null;
}

/** A completed run earns the success mark only when nothing is left open. */
function finishedClean(work: DelegationWork): boolean {
	return (
		work.status === "completed" &&
		!work.outcome &&
		(!work.proof ||
			PROOF_VERDICT_VARIANTS[work.proof.verdict.toLowerCase()] === "success")
	);
}

/** Decorative: the row's text or chip always says the same thing. */
export function DelegationStatusIcon({ work }: { work: DelegationWork }) {
	if (finishedClean(work))
		return <Check size={14} aria-hidden className="text-kumo-success" />;
	if (work.outcome || work.status === "completed")
		return <Warning size={14} aria-hidden className="text-kumo-warning" />;
	if (work.status === "failed")
		return <X size={14} aria-hidden className="text-kumo-danger" />;
	return <TreeStructure size={14} aria-hidden />;
}

export function DelegationStatusChip({ work }: { work: DelegationWork }) {
	if (work.outcome)
		return (
			<Badge variant="warning" data-status={work.outcome}>
				{OUTCOME_COPY[work.outcome].chip}
			</Badge>
		);
	if (work.status === "completed" && !finishedClean(work))
		return (
			<Badge variant="secondary" data-status={work.status}>
				Completed
			</Badge>
		);
	return <RunStatusChip status={work.status} />;
}
