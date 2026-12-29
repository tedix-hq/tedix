import { defaultRunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { humanHandInStep } from "@tedix/api-contract/schemas/work-item-detail";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { WorkExecutorSchema } from "@tedix/api-contract/schemas/work-execution";
import { workExecutorLabel } from "@tedix/api-contract/utils/work-executor-label";
import { formatAttemptCostUsd } from "@/lib/work-attempt-telemetry";
import { workDate } from "@/lib/work-detail";
import { workOwnerName, workStatusDetail } from "@/lib/work-display";
import type { WorkItemRow, WorkItemsFilters } from "./work-items-row-facts";

export const PRIORITY_LABELS: Record<WorkItemRow["priority"], string> = {
	urgent: "Urgent",
	high: "High",
	normal: "Normal",
	low: "Low",
};
export const PRIORITY_ORDER = Object.keys(PRIORITY_LABELS);

type ReadinessState = NonNullable<WorkItemRow["readiness"]>["state"];
/** What accepted Work that cannot start waits for; the reason line says why. */
const NOT_READY_LABELS: Partial<Record<ReadinessState, string>> = {
	evaluation_required: "Needs a decision before it can start",
	approval_blocked: "Waiting for approval",
	dependencies_blocked: "Waiting for another task",
	not_before: "Cannot start yet",
	landed_verifying: "Delivered, checking",
	already_running: "Work in progress",
};

export const WAIT_LABELS = {
	capability: "Capability",
	person: "A person’s answer",
	agent: "An agent’s answer",
	start_date: "Start date",
	check: "Independent check",
	failure_limit: "Failure limit",
	other: "Other reason",
} satisfies Record<NonNullable<WorkItemsFilters["waitingFor"]>, string>;

export function executorLabel(item: WorkItemRow): string {
	if (
		item.disposition === "accepted" &&
		item.executorType === null &&
		item.executorId === null
	)
		return "No one assigned";
	if (item.executorType === "human") return "A person";
	if (item.executorType === "tedi") return "Tedi";
	if (item.executorType === "team") return "Team";
	if (item.executorType === "organization") return "Organization";
	const executor = WorkExecutorSchema.safeParse(item.executorId);
	return executor.success ? workExecutorLabel(executor.data) : "Not set";
}

export function nextWorkAction(
	item: WorkItemRow,
	owner: string,
	executor: string,
	now: number,
	names?: Map<string, string>,
) {
	const last = item.latestAttempt;
	const rawPlan = item.metadata?.laneDispatch;
	const plan =
		rawPlan && typeof rawPlan === "object"
			? (rawPlan as { reason?: unknown; note?: unknown })
			: undefined;
	const reason = typeof plan?.reason === "string" ? plan.reason : undefined;
	const note = typeof plan?.note === "string" ? plan.note : undefined;
	const runner =
		item.executorType === "tedi"
			? workOwnerName("tedi", item.executorId, names)
			: executor;
	const reviewer = item.reviewerId
		? workOwnerName(item.reviewerType, item.reviewerId, names)
		: item.stewardId
			? workOwnerName(item.stewardType, item.stewardId, names)
			: owner;
	const since = last?.finishedAt ?? item.acceptedAt;
	const missing = last?.delivery?.remaining;
	if (item.disposition === "proposed")
		return {
			label: "Review proposal",
			who: owner,
			since: item.createdAt,
			missing: null,
		};
	if (item.disposition !== "accepted") return null;
	const humanStep = humanHandInStep(item);
	if (humanStep)
		return {
			label: humanStep.label,
			who:
				humanStep.reviewers ??
				names?.get(`user:${item.executorId}`) ??
				"Assigned person",
			since: item.handedInAt ?? item.updatedAt,
			missing:
				humanStep.changes ??
				(item.reviewDueAt ? `Due ${workDate(item.reviewDueAt)}` : null),
		};
	if (item.handedInAt)
		return {
			label:
				item.reviewPolicy === "approval"
					? "Waiting for approval"
					: "Waiting for review",
			who:
				(item.reviewRound ?? 0) >
					(typeof item.metadata?.reviewMaxRounds === "number"
						? item.metadata.reviewMaxRounds
						: defaultRunnerChecks.maxRounds) &&
				(!item.reviewWorkItemId ||
					item.reviewWorkItemId !== item.metadata?.reviewExtraCheckId)
					? owner
					: item.reviewWorkItemId
						? item.reviewExecutorId
							? workOwnerName(null, item.reviewExecutorId, names)
							: "Independent reviewer"
						: reviewer,
			since: item.handedInAt,
			missing: item.reviewDueAt ? `Due ${workDate(item.reviewDueAt)}` : null,
		};
	if (last?.outcome === "waiting_on_user")
		return {
			label: "Reply to the Work request",
			who: owner,
			since,
			missing: note ?? "Response to the open request",
		};
	if (item.activeAttempt) {
		const holder = item.activeAttempt;
		const harness = WorkExecutorSchema.safeParse(
			holder.agentSession?.split(":", 1)[0],
		);
		return {
			label: "Work in progress",
			who: harness.success
				? workExecutorLabel(harness.data)
				: holder.executorType === "tedi"
					? workOwnerName("tedi", holder.executorId, names)
					: runner,
			since: holder.startedAt,
			missing: null,
		};
	}
	// Readiness is the check runners make; only Work it passes can start.
	const readiness = item.readiness;
	if (readiness && !readiness.ready)
		return {
			label: NOT_READY_LABELS[readiness.state] ?? "Cannot start yet",
			who: reviewer,
			since,
			missing: readiness.reason,
		};
	if (!readiness && item.dispatchState === "held")
		return {
			label:
				last?.outcome === "landed_unverified"
					? "Unblock verification"
					: "Review why it stopped",
			who: reviewer,
			since,
			missing:
				note ??
				missing ??
				(reason ? workStatusDetail(reason) : "Check the hold on the task"),
		};
	const feedback = item.metadata?.handInFeedback;
	if (isRecord(feedback) && (!last || feedback.attemptId === last.attemptId))
		return {
			label: "Sent back for changes",
			who: item.executorId ? runner : owner,
			since: typeof feedback.at === "string" ? feedback.at : since,
			missing: typeof feedback.reason === "string" ? feedback.reason : null,
		};
	if (last?.outcome === "landed_unverified")
		return {
			label: "Delivered, checking",
			who: "Tedix",
			since: last?.delivery?.landedAt ?? since,
			missing: missing ?? "Verification of the accepted outcome",
		};
	if (last?.outcome === "succeeded")
		return {
			label: last.delivery?.verifiedAt
				? "Close verified work"
				: "Review result for closeout",
			who: reviewer,
			since: last.delivery?.verifiedAt ?? since,
			missing: last.delivery?.verifiedAt
				? null
				: "Confirmation that the accepted outcome was met",
		};
	if (item.startAt && Date.parse(item.startAt) > now)
		return {
			label: "Wait for scheduled start",
			who: item.executorId ? runner : owner,
			since: item.acceptedAt,
			missing: null,
		};
	if (last?.outcome)
		return {
			label: "Review the last run",
			who: item.executorId ? runner : owner,
			since,
			missing: missing ?? "A result that meets the acceptance criteria",
		};
	return {
		label: readiness?.ready
			? "Ready to start"
			: item.executorId
				? "Pick up work"
				: "Choose who should do this task",
		who: item.executorId ? runner : owner,
		since,
		missing: null,
	};
}

/**
 * What the item's finished runs cost. Unknown cost is never shown as $0; a
 * total that leaves out runs without a reported cost says it is a floor.
 */
export function runCostLabel(cost: WorkItemRow["runCost"]): {
	text: string;
	title: string;
} {
	if (!cost || cost.runs === 0)
		return { text: "—", title: "No finished runs yet" };
	const amount = cost.usd === null ? null : formatAttemptCostUsd(cost.usd);
	const runs = `Estimated across ${cost.runs} finished ${cost.runs === 1 ? "run" : "runs"}`;
	if (!amount)
		return { text: "Not recorded", title: `${runs}; none reported a cost` };
	return cost.unreported > 0
		? {
				text: `≥ ${amount}`,
				title: `${runs}; ${cost.unreported} reported no cost`,
			}
		: { text: amount, title: runs };
}
