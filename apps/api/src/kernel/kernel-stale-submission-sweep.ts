import type { getKernelRunForRecovery } from "@tedix/db/queries/kernel-do-storage";
import type { SubmissionSettleOutcome } from "@tedix/db/queries/runtime-submissions/settlement";
import { errorMessage } from "@tedix/worker-kit/error-message";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext } from "../rpc/context";
import {
	loadKernelChildRunSummary,
	type loadRuntimeSubmissionBridge,
} from "./kernel-lazy";
import { decideKernelSubmissionRecovery } from "./submission-recovery-decisions";

type SubmissionBridge = Awaited<ReturnType<typeof loadRuntimeSubmissionBridge>>;
type KernelRun = NonNullable<
	Awaited<ReturnType<typeof getKernelRunForRecovery>>
>;

/**
 * Don't sweep a submission until the normal settle path (turn-work completion + the run-reconcile at terminalization)
 * has had time to fire — the sweep is the missed-settle safety net, not the primary settler.
 */
const STALE_SUBMISSION_RECONCILE_THRESHOLD_MS = 2 * 60_000;
const STALE_SUBMISSION_RECONCILE_LIMIT = 50;
/**
 * A submission in `reserved` status older than this was latched by Step A (the reserve CAS won) but the finalize Step B
 * never committed — the DO was evicted between the two steps. 30 s is generous enough that a live two-step settle is
 * never raced (A→B is sub-millisecond when the DO is alive) while still giving fast recovery.
 */
const RESERVED_LATCH_SWEEP_MS = 30_000;
/** Terminal tedi run-event kinds (a settle from the choke point). */
const TERMINAL_TEDI_RUN_EVENT_KINDS = [
	"run.completed",
	"run.failed",
	"run.canceled",
] as const;

export async function scanStaleRunningSubmissions(
	db: BaseContext["db"],
	organizationId: string,
	nowMs: number,
) {
	const olderThanIso = new Date(
		nowMs - STALE_SUBMISSION_RECONCILE_THRESHOLD_MS,
	).toISOString();
	return (
		await import("@tedix/db/queries/runtime-submissions/read-models")
	).listStaleRunningSubmissions(
		db,
		organizationId,
		olderThanIso,
		STALE_SUBMISSION_RECONCILE_LIMIT,
	);
}

export async function readTediRunStatus(
	db: BaseContext["db"],
	{
		organizationId,
		tediId,
		runId,
	}: { organizationId: string; tediId: string; runId: string },
) {
	const terminalEvent = await (
		await import("@tedix/db/queries/kernel-runtime-events/tedi-reads")
	)
		.listTediRuntimeEvents(db, {
			organizationId,
			tediId,
			runId,
			kinds: [...TERMINAL_TEDI_RUN_EVENT_KINDS],
			limit: 1,
		})
		.then((rows) => rows[0]?.kind ?? null);
	let latestEventAt: string | null = null;
	if (!terminalEvent) {
		latestEventAt = await (
			await import("@tedix/db/queries/kernel-runtime-events/tedi-reads")
		)
			.listTediRuntimeEvents(db, {
				organizationId,
				tediId,
				runId,
				order: "desc",
				limit: 1,
			})
			.then((rows) => rows[0]?.createdAt ?? null);
	}
	return { terminalEvent, latestEventAt };
}

export async function recoverParentFromChildStatus(
	context: BaseContext,
	submissionBridge: SubmissionBridge,
	input: {
		organizationId: string;
		runId: string;
		conversationId: string;
		delegatedTediId: string;
		childRunId: string;
		runRow: KernelRun;
		recovery: Parameters<typeof decideKernelSubmissionRecovery>[0];
	},
): Promise<"settled" | "defer" | "proceed"> {
	const {
		organizationId,
		runId,
		conversationId,
		delegatedTediId,
		childRunId,
		runRow,
		recovery,
	} = input;
	try {
		const { summary: childSummary, readAvailable } = await (
			await loadKernelChildRunSummary()
		).readSingleChildRunObservation(context, {
			organizationId,
			tediId: delegatedTediId,
			runId: childRunId,
		});
		if (!readAvailable && !recovery.abortRequestedAt) return "defer";
		// Native command waits publish real observations without completing the child. Recheck freshness under the same
		// terminal/abort precedence before declaring its parent dead.
		if (
			decideKernelSubmissionRecovery({
				...recovery,
				childRun: childSummary
					? {
							status: childSummary.childRunStatus,
							latestEventAt: childSummary.childRunLatestEventAt,
						}
					: null,
			}) === null
		)
			return "defer";
		if (childSummary?.childRunStatus === "completed") {
			// Child completed substantively — settle parent completed.
			const now = new Date().toISOString();
			const existingMetadata = runRow.metadata;
			const patched = await (
				await import("@tedix/db/queries/kernel-do-storage")
			).transitionKernelRunForRecovery(context.db, {
				id: runId,
				organizationId,
				expectedStatus: runRow.status,
				patch: {
					status: "completed",
					progressLabel: "Done",
					progressDetail: null,
					completedAt: now,
					updatedAt: now,
					metadata: {
						...existingMetadata,
						...childSummary,
						source: "reconcileStaleSubmissions.crashSelfHeal",
					},
				},
			});
			if (!patched) return "defer";
			await submissionBridge.settleKernelSubmission(context.db, {
				runId,
				organizationId,
				conversationId,
				outcome: "settled",
				error: null,
			});
			return "settled";
		}
	} catch (selfHealError) {
		console.warn("[kernel] crash self-heal child re-check unavailable", {
			runId,
			exception: safeExceptionTopology(selfHealError),
		});
		if (!recovery.abortRequestedAt) return "defer";
	}
	return "proceed";
}

export async function sweepReservedSubmissionLatches(
	context: BaseContext,
	submissionBridge: SubmissionBridge,
	organizationId: string,
	nowMs: number,
): Promise<number> {
	// Step A of the two-step settle (reserve CAS) can win while Step B
	// (finalize) never commits — the DO is evicted between the two steps.
	// The row sits `reserved` with `metadata.reservedOutcome` recording the
	// intended terminal status. Re-drive Step B for any reserved row older
	// than RESERVED_LATCH_SWEEP_MS; `settleSubmission` internally handles
	// the re-drive path (CAS on `status='reserved'`), so this is exactly-once.
	const reservedOlderThan = new Date(
		nowMs - RESERVED_LATCH_SWEEP_MS,
	).toISOString();
	let reservedSwept = 0;
	try {
		const reservedRows = await (
			await import("@tedix/db/queries/runtime-submissions/read-models")
		).listPendingReservedSubmissions(
			context.db,
			organizationId,
			reservedOlderThan,
			STALE_SUBMISSION_RECONCILE_LIMIT,
		);
		for (const row of reservedRows) {
			if (!row.runId) continue;
			// Read the intended outcome from the metadata stamp written by Step A. Fall back to "failed" for a reserved row
			// that has no recorded outcome (corrupt latch — fail-closed).
			const reservedOutcome = (row.metadata as Record<string, unknown> | null)
				?.reservedOutcome;
			const outcome: SubmissionSettleOutcome =
				reservedOutcome === "settled" ||
				reservedOutcome === "failed" ||
				reservedOutcome === "canceled"
					? reservedOutcome
					: "failed";
			try {
				if (row.subjectKind === "kernel") {
					const conversationId =
						row.conversationId ??
						(
							await (
								await import("@tedix/db/queries/kernel-do-storage")
							).getKernelRunForRecovery(context.db, {
								id: row.runId,
								organizationId,
							})
						)?.conversationId;
					await submissionBridge.settleKernelSubmission(context.db, {
						runId: row.runId,
						organizationId,
						conversationId: conversationId ?? "",
						outcome,
						error:
							outcome === "failed"
								? "reserved latch sweep — finalize step never committed"
								: null,
					});
				} else {
					// tedi subject (tedi_message or skill_workflow)
					await submissionBridge.settleTediSubmission(context.db, {
						runId: row.runId,
						organizationId,
						outcome,
						error:
							outcome === "failed"
								? "reserved latch sweep — finalize step never committed"
								: null,
					});
				}
				reservedSwept += 1;
			} catch (rowError) {
				console.warn("[kernel] reserved-latch sweep error for run", {
					runId: row.runId,
					exception: safeExceptionTopology(rowError),
				});
			}
		}
	} catch (reservedSweepError) {
		console.warn(
			"[kernel] reserved-latch sweep failed",
			errorMessage(reservedSweepError),
		);
	}
	return reservedSwept;
}
