import { nonNullRecord } from "./runtime-shared";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";

type ReconciledWake = Awaited<
	ReturnType<NonNullable<KernelTurnWorkDeps["reconcileInboxWakeRuns"]>>
>;

export function matchInboxWake(
	runtimeMetadata: KernelTurnWorkInput["runtimeMetadata"],
) {
	if (runtimeMetadata?.source !== "kernel.inboxWakeAlarm") return null;

	// Stale wakes with no child IDs still reconcile and complete quietly.
	const ids = runtimeMetadata.kernelInboxRunIds;
	const childRunIds = Array.isArray(ids)
		? ids.filter((id): id is string => typeof id === "string")
		: [];
	const queuedAtByChildRunId = Object.fromEntries(
		Object.entries(
			nonNullRecord(runtimeMetadata.kernelInboxQueuedAt) ?? {},
		).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
	return { childRunIds, wake: { queuedAtByChildRunId } };
}

export function matchInboxWakeDelivery({
	runs,
	synthesisBranches = [],
	freshlySettledChildRunIds,
	canonicalDirectCompletionChildRunIds = new Set<string>(),
}: ReconciledWake) {
	// Canonical direct completions already have a parent event. Only fallback
	// direct runs and branches of a terminal plan are delivered by this wake.
	const freshDirectRuns = runs.filter(
		(run) =>
			typeof run.childRunId === "string" &&
			freshlySettledChildRunIds.has(run.childRunId) &&
			!canonicalDirectCompletionChildRunIds.has(run.childRunId),
	);
	const freshlyCompletedRuns = freshDirectRuns.filter(
		(run) => run.status === "completed",
	);
	const freshlyFailedRuns = freshDirectRuns.filter(
		(run) => run.status === "failed",
	);
	const directBranchIds = new Set(
		[...freshlyCompletedRuns, ...freshlyFailedRuns]
			.map((run) => run.childRunId)
			.filter((id): id is string => typeof id === "string"),
	);
	// Plan convergence delivers all terminal branches, including those that
	// settled before this wake.
	const planBranches = synthesisBranches.filter(
		(branch) => !directBranchIds.has(branch.childRunId),
	);
	const completedBranches = [
		...freshlyCompletedRuns.flatMap((run) =>
			run.childRunId && run.delegatedTediId
				? [{ childRunId: run.childRunId, delegatedTediId: run.delegatedTediId }]
				: [],
		),
		...planBranches
			.filter((branch) => branch.status === "completed")
			.map((branch) => ({
				childRunId: branch.childRunId,
				delegatedTediId: branch.delegatedTediId,
			})),
	];
	const failedCount =
		freshlyFailedRuns.length +
		planBranches.filter(
			(branch) => branch.status === "failed" || branch.status === "canceled",
		).length;
	return { completedBranches, failedCount };
}
