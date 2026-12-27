import {
	CloudPushHandoffSchema,
	RUNNER_ONLY_REPOSITORY,
} from "@tedix/api-contract/utils/cloud-push";
import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-execution";
import type { WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import {
	assignedExecutor,
	dispatchPlan,
	isLocalAssignment,
	matchesLaneAssignment,
	requiredRepository,
} from "./lane-dispatch-assignment";
import { leaseMayBeLive } from "./lane-dispatch-attempts";
import type { DispatchItem } from "./lane-dispatch-projection";
import { OWNER_HOLD, ownerHold } from "./lane-dispatch-requests";
import type { ServeOptions } from "./lane-serve-options";

export function coordinatorSkip(item: DispatchItem): string | undefined {
	const plan = dispatchPlan(item);
	if (!plan.success) return "Work has no ready coordinator selection";
	if (plan.data.state === "held")
		return plan.data.reason
			? `Coordinator hold: ${plan.data.reason}`
			: "Coordinator hold";
}

/**
 * Work of another project that names no repository: that project's runner
 * takes it, so a project runner skips it without logging it on every pass.
 */
export const OUTSIDE_RUNNER_PROJECT =
	"Work outside the runner project must name a matching repository";

export function revisionDispatchSkip(
	item: DispatchItem,
	executor: ServeOptions["executor"],
	coordinated: boolean,
	repository?: string,
	project?: string,
): string | undefined {
	if (item.disposition !== "accepted") return "Work is not accepted";
	if (
		!matchesLaneAssignment(item, executor) &&
		!(coordinated && isLocalAssignment(item, "any-local"))
	)
		return `Work is not assigned to ${executor}`;
	const required = requiredRepository(item);
	if (
		!item.projectId &&
		!(
			required === RUNNER_ONLY_REPOSITORY &&
			CloudPushHandoffSchema.safeParse(item.metadata?.cloudPushHandoff).data
				?.workVersion === item.version
		)
	)
		return "Work has no project";
	if (required && required !== repository)
		return `Work requires the ${required} repository`;
	if (project && item.projectId !== project && !required)
		return OUTSIDE_RUNNER_PROJECT;
	if (coordinated) {
		const skip = coordinatorSkip(item);
		if (skip) return skip;
	}
	// A declared exact executor+model pins this Work to one harness: another
	// named lane cannot claim it (an any-local lane narrows at route time).
	const modelPin = laneDispatchModelRequirement(item.metadata?.laneDispatch);
	if (modelPin && executor !== "any-local" && modelPin.executor !== executor)
		return `Work requires ${modelPin.executor || "another executor"} on model ${modelPin.model || "(unset)"}`;
}

export function dispatchSkip(
	item: DispatchItem,
	comments: Pick<WorkItemComment, "authorType" | "authorId" | "body">[] = [],
	executor: ServeOptions["executor"] = "codex",
	coordinated = false,
	repository?: string,
	project?: string,
): string | undefined {
	return (
		revisionDispatchSkip(item, executor, coordinated, repository, project) ??
		liveDispatchSkip(item, comments)
	);
}

export function liveDispatchSkip(
	item: DispatchItem,
	comments: Pick<WorkItemComment, "authorType" | "authorId" | "body">[],
): string | undefined {
	if (item.startAt && Date.parse(item.startAt) > Date.now())
		return `Work is scheduled for ${item.startAt}`;
	if (item.activeAttempt && leaseMayBeLive(item.activeAttempt))
		return "Work already has a live Attempt";
	// Workspace chat records the requesting person as owner. The brief is
	// their instruction to the coding agent; protected effects are gated at use.
	if (
		item.workKind === "coding" &&
		item.sourceSessionKey?.startsWith("workspace:") &&
		item.accountableOwnerType === "user" &&
		item.accountableOwnerId
	)
		return;
	const hold = ownerHold(item);
	if (!hold) return;
	if (item.accountableOwnerType !== "user" || !item.accountableOwnerId)
		return `${OWNER_HOLD}: ${hold.cause}, and the task has no person as its accountable owner. Make a person its owner; they then allow or refuse it.`;
	const assigned = String(assignedExecutor(item) ?? "");
	// Any version: an older permission still stands after the task is edited.
	const note = new RegExp(`^Delegation: ${assigned}(?:\\s|$)`, "m");
	const allowed = comments.some(
		(comment) =>
			comment.authorType === "user" &&
			comment.authorId === item.accountableOwnerId &&
			note.test(comment.body),
	);
	if (!allowed)
		return `${OWNER_HOLD}: ${hold.cause}. The owner allows it with Allow on the request, or a comment that starts with "Delegation: ${assigned}".`;
}

/** Bound per-item rereads of Work that is waiting. All lanes share one login's gateway budget. */
export const HELD_ITEM_RECHECK_MS = 5 * 60_000;
