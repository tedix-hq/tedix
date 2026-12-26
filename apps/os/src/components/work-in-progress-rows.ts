import type { WorkExecutor } from "@tedix/api-contract/schemas/work-execution";
import type {
	WorkMap,
	WorkMapActor,
	WorkMapItem,
	WorkMapSignal,
} from "@tedix/api-contract/schemas/work-map";
import type { WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import type * as z from "zod";
import { workDate } from "@/lib/work-detail";
import type { ProgressView } from "@/lib/work-home-search";
import { workExecutorLabel } from "./work-executor-labels";
import { waitDate } from "./work-items-row-facts";

export type InProgressGroup =
	| "working"
	| "waiting"
	| "ready"
	| "queued"
	| "stuck";

/** The groups each count above the Work tabs stands for. */
export const PROGRESS_VIEW_GROUPS: Record<
	ProgressView,
	readonly InProgressGroup[]
> = {
	running: ["working"],
	stuck: ["stuck"],
	waiting: ["waiting"],
	// Together, so the count holds while readiness is still being checked.
	"not-started": ["ready", "queued"],
};

export function progressViewRows(
	rows: readonly InProgressRow[],
	view: ProgressView,
): InProgressRow[] {
	return rows.filter((row) => PROGRESS_VIEW_GROUPS[view].includes(row.group));
}

type Readiness = z.infer<typeof WorkItemReadinessSchema>;

/**
 * Whether queued Work can start, from the readiness check runners make. Null
 * means the check could not be read; a missing entry, that it is still loading.
 */
export type QueuedReadiness = ReadonlyMap<string, QueuedCheck | null>;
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
	not_before: "Paused until what it waits for is ready.",
	terminal: "It is already closed.",
};

const ANSWER_WAIT =
	/^(?:Waiting (?:on|for) [^.]*\banswer\b|Reassignment is waiting on )/;
const ANSWER_REASON = "Waiting for someone to answer a question.";

/**
 * Readiness reasons are written for runners, with ids, commands and exact
 * times. This says the same in one short sentence for a person.
 */
function notReadyReason(
	check: QueuedCheck,
	blocked: WorkMapSignal | undefined,
): string {
	if (check.state === "ready") return "Ready to start.";
	const detail = check.reasons[0]?.detail ?? "";
	if (check.attemptLimitReached)
		return "It failed too often, so someone must decide whether to try again.";
	if (check.runLimit)
		return "It used all its runs, so its owner must allow another.";
	switch (check.state) {
		case "not_before": {
			const date = waitDate(detail);
			if (date) return `Scheduled to start ${workDate(date)}.`;
			if (detail.startsWith("Waiting for an executor with "))
				return NOT_READY_REASONS.capability_blocked;
			if (detail.startsWith("Waiting for approval "))
				return NOT_READY_REASONS.approval_blocked;
			const other = /^Waiting for Work \S+ \((.+)\)$/s.exec(detail)?.[1];
			if (other) return `Waiting for “${other}” to finish.`;
			if (/^(?:Failed \d+ times|Lane retry backoff)/.test(detail))
				return "The last run failed, so it will be tried again soon.";
			if (ANSWER_WAIT.test(detail)) return ANSWER_REASON;
			break;
		}
		case "dependencies_blocked":
			if (blocked) return blocked.reason;
			if (detail === "Waiting for its children")
				return "Waiting for its smaller tasks to finish.";
			break;
		case "evaluation_required":
			if (detail.startsWith("Handed in. "))
				return "Finished and waiting for review.";
			if (detail.startsWith("Runners do not start it again: "))
				return "An agent finished it, and its owner must review the result.";
			if (ANSWER_WAIT.test(detail)) return ANSWER_REASON;
			break;
	}
	return NOT_READY_REASONS[check.state];
}

export type InProgressRow = {
	id: string;
	title: string;
	group: InProgressGroup;
	/** One plain sentence: why it is in this group. */
	reason: string | null;
	/** Shorter than `reason` when that quotes a note, for the overview. */
	summary?: string;
	/** A recorded blocker or a readiness check that says it cannot start. */
	blocked?: boolean;
	executor: string | null;
	since: string | null;
	actor: WorkMapActor | null;
	interactionId?: string;
};

const STUCK = new Set(["held", "stalled", "conflict"]);

function isViewer(actor: WorkMapActor, viewerId: string | undefined) {
	return Boolean(viewerId) && actor.type === "user" && actor.id === viewerId;
}

export function agentName(executor: string | null) {
	if (!executor || executor === "human") return null;
	if (executor === "t3" || executor === "any-local") return "Local agent";
	return workExecutorLabel(executor as WorkExecutor);
}

/** Held and stalled reasons can quote a whole note from an agent. */
function stuckSummary(signal: WorkMapSignal) {
	if (signal.kind === "held")
		return "It stopped, and someone must check it before it can go on.";
	if (signal.since && signal.reason.startsWith("No progress since "))
		return `No progress since ${workDate(signal.since)}.`;
	return undefined;
}

/** Why queued work has not started, in plain words. */
function queuedReason(item: WorkMapItem, blocked: WorkMapSignal | undefined) {
	if (blocked) return blocked.reason;
	if (item.attemptState === "queued") return "Waiting for a free agent.";
	const agent = agentName(item.executor);
	if (agent) return `Waiting for ${agent} to pick it up.`;
	if (item.executor === "human") return "Waiting for a person to start it.";
	return "Nobody is assigned to do it yet.";
}

/**
 * Sorts accepted Work into Working, Waiting for you, Ready, Queued and Stuck.
 * Proposed work is left to Needs you. Work is running exactly when it is in
 * `running`, the list Home and Updates count: an agent that stopped reporting
 * is not in it, and one that still reports is working even while a question
 * is open.
 */
export function inProgressRows(
	map: Pick<WorkMap, "items">,
	viewerId: string | undefined,
	running: ReadonlySet<string>,
	readiness?: QueuedReadiness,
): InProgressRow[] {
	return map.items
		.filter((item) => item.disposition === "accepted" || running.has(item.id))
		.map((item): InProgressRow => {
			const base = {
				id: item.id,
				title: item.title,
				executor: item.executor,
			};
			if (running.has(item.id))
				return {
					...base,
					group: "working",
					reason: null,
					since: item.lastEventAt,
					actor: null,
				};
			const mine = item.signals.find(
				(signal) =>
					signal.kind === "waiting_on_person" &&
					isViewer(signal.actor, viewerId),
			);
			if (mine)
				return {
					...base,
					group: "waiting",
					reason: mine.reason,
					since: mine.since,
					actor: mine.actor,
					interactionId: mine.interactionId,
				};
			const stuck =
				item.signals.find((signal) => STUCK.has(signal.kind)) ??
				item.signals.find((signal) => signal.kind === "waiting_on_person");
			if (stuck)
				return {
					...base,
					group: "stuck",
					reason: stuck.reason,
					summary: stuckSummary(stuck),
					since: stuck.since,
					actor: stuck.actor,
					interactionId: stuck.interactionId,
				};
			const blocked = item.signals.find((signal) => signal.kind === "blocked");
			const check = readiness?.get(item.id);
			// Only Work readiness passes counts as ready to start.
			return {
				...base,
				group: check?.ready ? "ready" : "queued",
				blocked: !check?.ready && Boolean(blocked || check),
				reason: check
					? check.ready
						? queuedReason(item, undefined)
						: notReadyReason(check, blocked)
					: readiness && check === undefined
						? "Checking whether it can start."
						: queuedReason(item, blocked),
				since: item.lastEventAt,
				actor: blocked?.actor ?? null,
			};
		});
}
