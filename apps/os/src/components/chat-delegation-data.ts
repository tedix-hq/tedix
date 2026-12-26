import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type {
	HomeRun,
	HomeRunDetail,
} from "@tedix/api-contract/schemas/kernel-runs";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	plainFailure,
	plainRuntimeLabel,
} from "@/lib/delegation-activity-labels";
import { asString, TERMINAL_RUN_STATUSES } from "./chat-card-data";

export type DelegationWork = {
	/** Parent Home run id — the cancel/steer/retry target. */
	runId: string;
	childRunId: string | null;
	delegatedTediId: string | null;
	status: TediRunStatus;
	/** Activity or failure reason from the durable parent run, in plain words. */
	activityLabel?: string | null;
	/** The runtime's own failure record, kept for a hover title. */
	failure?: { reason: string | null; error: string | null } | null;
	outcome?: DelegationOutcome | null;
	/**
	 * What the run recorded as missing (`childRunBlocker.detail`, else
	 * `childRunStopDetail`). Set only for `needs_you` and `blocked`.
	 */
	outcomeDetail?: string | null;
	/**
	 * `metadata.delegationProof` on the parent run: the kernel's verdict on the
	 * delegated result's evidence. Rendered as a chip, never as prose — the
	 * assistant body no longer carries proof notes.
	 */
	proof?: DelegationProof | null;
	/**
	 * Timing and usage of the parent run plus the delegated run's own settled
	 * charge, for live progress and the summary.
	 */
	timing?: Pick<
		HomeRun,
		| "progress"
		| "createdAt"
		| "startedAt"
		| "completedAt"
		| "updatedAt"
		| "usage"
		| "settledCharge"
	>;
};

/**
 * What a finished run left open, separate from its run status: `needs_you`
 * when the worker was blocked on something only the person can connect or
 * allow, `blocked` when it stopped before producing anything, and
 * `needs_follow_up` / `task_failed` when the worker declared its task unfinished.
 */
type DelegationOutcome =
	| "needs_you"
	| "blocked"
	| "needs_follow_up"
	| "task_failed";

export type DelegationProof = { verdict: string; note: string | null };

/** Reads `metadata.delegationProof = { verdict, note }` off a run. */
function delegationProofFromRun(run: HomeRunDetail): DelegationProof | null {
	const proof = asRecord(asRecord(run.metadata)?.delegationProof);
	if (!proof || typeof proof.verdict !== "string" || !proof.verdict.trim()) {
		return null;
	}
	return {
		verdict: proof.verdict.trim(),
		note:
			typeof proof.note === "string" && proof.note.trim()
				? proof.note.trim()
				: null,
	};
}

/**
 * Projects a run-set row into delegation-card state; null when the run
 * delegated nothing. `delegatedTediId`/`childRunId` also arrive on the
 * parent-stream `message.completed`/terminal payloads — the run set is the
 * durable join.
 */
export function delegationFromRun(run: HomeRunDetail): DelegationWork | null {
	const childRunId = run.childRunId ?? null;
	const delegatedTediId = run.delegatedTediId ?? null;
	if (!childRunId && !delegatedTediId) return null;
	const metadata = asRecord(run.metadata);
	const childStatus = metadata?.childRunStatus;
	const status =
		run.status === "partial"
			? "completed"
			: !TERMINAL_RUN_STATUSES.has(run.status) &&
				  (childStatus === "failed" ||
						childStatus === "completed" ||
						childStatus === "canceled")
				? childStatus
				: run.status;
	const outcome =
		run.status === "partial"
			? "needs_follow_up"
			: delegationOutcomeFromMetadata(status, metadata);
	const envelope = asRecord(metadata?.delegationFailure);
	const failure =
		status === "failed"
			? {
					reason: asString(envelope?.reason) ?? null,
					error:
						asString(envelope?.error) ??
						asString(metadata?.childRunPreview) ??
						run.progress?.detail ??
						null,
				}
			: null;
	return {
		runId: run.id,
		childRunId,
		delegatedTediId,
		status,
		activityLabel: failure
			? plainFailure(failure)
			: plainRuntimeLabel(run.progress?.label ?? run.progress?.detail),
		failure,
		outcome,
		outcomeDetail:
			outcome === "needs_you" || outcome === "blocked"
				? asString(asRecord(metadata?.childRunBlocker)?.detail)?.trim() ||
					asString(metadata?.childRunStopDetail)?.trim() ||
					null
				: null,
		proof: delegationProofFromRun(run),
		timing: {
			progress: run.progress,
			createdAt: run.createdAt,
			startedAt: run.startedAt,
			completedAt: run.completedAt,
			updatedAt: run.updatedAt,
			usage: run.usage,
			settledCharge: run.settledCharge,
		},
	};
}

/**
 * A blocked child (`childRunStopReason: "blocked"` / `childRunBlocker`) needs
 * the person; a child that stopped before producing anything was blocked by
 * its own limits. A completed child can still declare its task unfinished
 * (`childTaskOutcome`). Everything else keeps the status verb.
 */
function delegationOutcomeFromMetadata(
	status: TediRunStatus,
	metadata: Record<string, unknown> | null,
): DelegationOutcome | null {
	if (!metadata || (status !== "failed" && status !== "completed")) return null;
	if (
		metadata.childRunStopReason === "blocked" ||
		asRecord(metadata.childRunBlocker)
	)
		return "needs_you";
	if (
		typeof metadata.childRunStopReason === "string" &&
		typeof metadata.childRunPreview === "string" &&
		/^No output was produced\b/.test(metadata.childRunPreview)
	)
		return "blocked";
	if (status === "completed") {
		if (metadata.childTaskOutcome === "needs_follow_up")
			return "needs_follow_up";
		if (metadata.childTaskOutcome === "failed") return "task_failed";
	}
	return null;
}

/**
 * Deduplicates delegation cards by delegated work identity
 * (`childRunId ?? runId`): N run-set rows carrying the same child run must
 * render ONE card. A terminal row beats an active one; among equals the
 * newest `createdAt` wins, so the card always shows the latest status.
 */
export function dedupeDelegations(runs: readonly HomeRun[]): DelegationWork[] {
	const byKey = new Map<
		string,
		{ work: DelegationWork; createdAt: number; terminal: boolean }
	>();
	for (const run of runs) {
		const work = delegationFromRun(run);
		if (!work) continue;
		const key = work.childRunId ?? work.runId;
		const terminal = TERMINAL_RUN_STATUSES.has(work.status);
		const createdAt = Date.parse(run.createdAt) || 0;
		const existing = byKey.get(key);
		const wins =
			!existing ||
			(terminal && !existing.terminal) ||
			(terminal === existing.terminal && createdAt >= existing.createdAt);
		if (wins) byKey.set(key, { work, createdAt, terminal });
	}
	return [...byKey.values()].map((entry) => entry.work);
}
