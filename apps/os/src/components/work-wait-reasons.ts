import type { WorkMapSignal } from "@tedix/api-contract/schemas/work-map";
import type { WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import type * as z from "zod";
import { plainWorkText, workDate } from "@/lib/work-detail";
import { workStatusDetail } from "@/lib/work-display";
import { isLocalSession } from "@/lib/local-inference";

type Readiness = z.infer<typeof WorkItemReadinessSchema>;

export type QueuedCheck = Pick<
	Readiness,
	"state" | "ready" | "reasons" | "attemptLimitReached" | "runLimit"
>;

const NOT_READY_REASONS: Record<
	Exclude<Readiness["state"], "ready">,
	string
> = {
	landed_verifying: "Delivered and being checked.",
	not_accepted: "Nobody has accepted it yet.",
	purpose_blocked: "It needs a current goal before it can start.",
	dependencies_blocked: "Waiting for another task to finish.",
	capability_blocked: "Waiting for an agent with the access it needs.",
	approval_blocked: "Waiting for approval.",
	budget_blocked: "Its budget does not allow another run.",
	resource_blocked: "Waiting for something another task is using.",
	task_contract_blocked: "Its task details need a fix before it can start.",
	evaluation_required: "On hold until someone decides what happens next.",
	already_running: "An agent is already working on it.",
	not_before: "Paused, and no reason was given.",
	terminal: "It is already closed.",
};

const FAILED_TOO_OFTEN =
	"It failed too often, so someone must decide whether to try again.";
const ANSWER_REASON = "Waiting for someone to answer a question.";
const BRIEF_LENGTH = 160;

/**
 * A blocker someone wrote, cut to whole sentences that fit a row. Ids, exact
 * times and commands go; the task itself shows the full text.
 */
function brief(text: string): string {
	const plain = plainWorkText(text)
		.replace(/\s*\([^()]*\b(?=[a-f]*\d)[0-9a-f]{8}\b[^()]*\)/g, "")
		.replace(/\b20\d\d-\d\d-\d\dT[\d:.]+Z/g, (date) => workDate(date))
		.replace(/\b[0-9a-f]{40}\b/g, "a commit")
		.replace(/\s+/g, " ")
		.trim();
	let kept = "";
	for (const { segment } of new Intl.Segmenter("en", {
		granularity: "sentence",
	}).segment(plain)) {
		if (/\btedix work\b/.test(segment)) continue;
		const next = kept + segment;
		if (next.trimEnd().length > BRIEF_LENGTH) {
			kept ||= `${segment.slice(0, BRIEF_LENGTH).replace(/\s+\S*$/, "")}…`;
			break;
		}
		kept = next;
	}
	return kept.trim().replace(/([^.!?…])$/, "$1.");
}

export function scheduledStart(detail: string) {
	return (
		/^Waits for its start date, (\S+?)\.(?:\s|$)/.exec(detail)?.[1] ??
		/^Its (?:Check|Fix) is scheduled to start at (\S+)\.$/.exec(detail)?.[1]
	);
}

/** What a wait recorded by a run, a Check or the runner is for. */
function waitReason(detail: string): string | null {
	const match = (pattern: RegExp) => pattern.exec(detail);

	const start = scheduledStart(detail);
	if (start) {
		const step = /^Its (Check|Fix) is scheduled/.exec(detail)?.[1];
		return `${step ? `Its ${step} is scheduled` : "Scheduled"} to start ${workDate(start)}.`;
	}
	const recheck = match(
		/^Waiting until (\S+?)\. The Check runs again by itself then: (.+)$/s,
	);
	if (recheck)
		return `The check runs again on ${workDate(recheck[1]!)}: ${brief(recheck[2]!)}`;
	const retry = match(/^Waiting until (\S+?)\.(?:\s+(.+))?$/s);
	if (retry)
		return `Will be tried again on ${workDate(retry[1]!)}${retry[2] ? `: ${brief(retry[2])}` : "."}`;
	const failed = match(/^Failed (\d+) times.*?Recheck at (\S+?);/s);
	if (failed)
		return `It failed ${failed[1]} times in a row. It will be tried again on ${workDate(failed[2]!, true)}.`;
	if (detail.startsWith("Lane retry backoff"))
		return "The last run failed, so it will be tried again soon.";

	const access = match(
		/^(?:Reassignment is waiting on [^:]*: )?(?:Waiting for an executor with |Missing capability )(.+?)(?: \(runner wrote:.*|\. No verification delegate.*|\. To withdraw it.*)?$/s,
	);
	if (access)
		return `Waiting for an agent with this access: ${brief(access[1]!.replace(/[:_]/g, " "))}`;
	const other = match(
		/^Waiting for Work \S+ \((.+?)\)(?:\. No verification delegate.*)?$/s,
	);
	if (other) return `Waiting for “${other[1]}” to finish.`;
	if (detail.startsWith("Waiting for approval "))
		return NOT_READY_REASONS.approval_blocked;
	if (detail.startsWith("Waiting for review of approval "))
		return "Its approval can no longer be used, so someone must decide what happens next.";
	const release = match(/^Waiting for an? (.+) release containing /);
	if (release) return `Waiting for the next ${release[1]} release.`;
	const deploy = match(/^Waiting for Ship to report \S+ live(?: on (.+))?$/);
	if (deploy)
		return `Waiting for its change to go live${deploy[1] ? ` on ${deploy[1]}` : ""}.`;
	if (detail.startsWith("Waiting for completion review"))
		return "An agent says it is done, and someone must confirm it.";

	const question = match(
		/^(?:Waiting for the (.+?)'s answer(?: \([^)]*\))?|No accountable person can answer this owner-only question yet|No verification delegate or steward is configured for this question|Waiting for triage to identify who can answer this question): (.+)$/s,
	);
	if (question)
		return `Waiting for ${/^(?:accountable person|owner)$/.test(question[1] ?? "") ? "its owner" : "someone"} to answer: ${brief(question[2]!)}`;
	const runQuestion = match(
		/^Waiting for an answer to the run's question: "(.+)"\. This ended run /s,
	);
	if (runQuestion)
		return `Waiting for someone to answer: ${brief(runQuestion[1]!)}`;
	if (
		/^(?:Waiting (?:on|for) [^.]*\banswer\b|Reassignment is waiting on )/.test(
			detail,
		)
	)
		return ANSWER_REASON;

	const missing = match(
		/^(?:Waiting for (?:.*?\((?:asked .*?|nobody is set up to be asked)\)+|[^:]*): )?(?:The independent Check could not judge: )?(.+)$/s,
	);
	if (missing && missing[1] !== detail)
		return `Waiting for this first: ${brief(missing[1]!)}`;
	const paused = match(/^Waiting(?: after two deferrals)?\. (.+)$/s);
	if (paused)
		return `Paused: ${brief(paused[1]!.replace(/\.? Update the Work when the blocker clears\.$/, ""))}`;
	return null;
}

/**
 * Readiness reasons are written for runners, with ids, commands and exact
 * times. This names the same blocker in a sentence or two for a person. Text
 * it does not know is shortened, never replaced with a guess.
 */
export function notReadyReason(
	check: QueuedCheck,
	blocked: WorkMapSignal | undefined,
): string {
	if (check.state === "ready") return "Ready to start.";
	const detail = check.reasons[0]?.detail ?? "";
	if (check.attemptLimitReached) return FAILED_TOO_OFTEN;
	if (check.runLimit)
		return "It used all its runs, so its owner must allow another.";
	if (
		isLocalSession() &&
		detail.includes("Choose a runner to start the task again.")
	)
		return workStatusDetail(detail);
	switch (check.state) {
		case "landed_verifying":
		case "evaluation_required": {
			const wait = /^(?:Landed, verifying|Handed in)\. Check \S+: (.+)$/s.exec(
				detail,
			)?.[1];
			if (wait) {
				const text = wait.replace(/\.$/, "");
				return `Delivered, but not checked yet. ${waitReason(text) ?? brief(text)}`;
			}
			if (detail.startsWith("Landed, verifying. Waiting "))
				return "Delivered and waiting to be checked.";
			if (check.state === "landed_verifying") break;
			if (/\brethink failed\b/.test(detail))
				return "Its check failed again, so its owner must decide what happens next.";
			if (detail.startsWith("Handed in. "))
				return / for approval by /.test(detail)
					? "Finished and waiting for approval."
					: "Finished and waiting to be checked.";
			if (detail.startsWith("Runners do not start it again: "))
				return "An agent finished it, and its owner must review the result.";
			if (/\btask failure limit\b/.test(detail)) return FAILED_TOO_OFTEN;
			if (!detail || /^(?:A dispatch plan holds|Eligibility )/.test(detail))
				break;
			return waitReason(detail) ?? `On hold: ${brief(detail)}`;
		}
		case "not_before":
			if (detail) return waitReason(detail) ?? `Paused: ${brief(detail)}`;
			break;
		case "capability_blocked":
			return waitReason(detail) ?? NOT_READY_REASONS.capability_blocked;
		case "dependencies_blocked":
			if (blocked) return blocked.reason;
			if (detail === "Waiting for its children")
				return "Waiting for its smaller tasks to finish.";
			break;
		case "approval_blocked": {
			if (/^This \S+-risk Work needs a second approval/.test(detail))
				return "It needs a second approval, from another organization owner or admin.";
			const approval = /^Missing approval (.+)$/s.exec(detail)?.[1];
			const risk = approval && /^risk:(.+)$/.exec(approval)?.[1];
			if (risk) return `Waiting for someone to approve this ${risk}-risk task.`;
			if (approval)
				return `Waiting for this approval: ${brief(approval.replace(/[:_]/g, " "))}`;
			break;
		}
		case "budget_blocked":
			if (/^(?:Waiting\. |The .+ budget is used up)/.test(detail))
				return waitReason(detail) ?? brief(detail);
			break;
	}
	return NOT_READY_REASONS[check.state];
}

/**
 * The recorded reason of held Work, or null when only the hold is known. The
 * Work map says its owner paused it for every hold, including finished Work
 * that waits for its check.
 */
export function holdReason(check: QueuedCheck): string | null {
	const known =
		check.state === "landed_verifying" ||
		(check.state === "not_before" &&
			!!scheduledStart(check.reasons[0]?.detail ?? "")) ||
		(check.state === "evaluation_required" &&
			!check.reasons[0]?.detail.startsWith("A dispatch plan holds"));
	return known ? notReadyReason(check, undefined) : null;
}

/** A hold can quote a whole note from an agent or a Check. */
export function heldSummary(note: string): string {
	const finding =
		/^Check round \d+ failed.*?New findings:\s*- \w+: ([^\n]+)/s.exec(
			note,
		)?.[1];
	if (finding) return `A check found a problem: ${brief(finding)}`;
	if (/^Check round \d+ failed/.test(note))
		return "Its last check failed, and the problems it found are still open.";
	return waitReason(note) ?? brief(note);
}
