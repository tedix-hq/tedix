/**
 * Skill + skill_runs data access.
 *
 * Worker-local adapter for the authoritative `skill_runs` snapshot and the
 * engine-confirmed lifecycle transitions owned by this runtime. The public
 * API uses `@tedix/db/queries/skill-runs/*`; this module deliberately keeps the
 * smaller binding-level projection needed during Workflow dispatch/resume.
 */

import type { DbClient } from "@tedix/db/client";
import { reconcileSkillWorkflowDispatchRationale } from "@tedix/db/queries/rationale-records/workflow";
import * as runMutations from "@tedix/db/queries/skill-runtime-store/mutations";
import * as runRestart from "@tedix/db/queries/skill-runtime-store/restart";
import * as runReads from "@tedix/db/queries/skill-runtime-store/runs";
import {
	createPinnedSkillRun,
	createPinnedSkillRunWithinCap,
	type CreatePinnedSkillRunParams,
} from "@tedix/db/queries/skill-runs/create";
import {
	getPinnedSkillWorkflowSource,
	listSkillRunsAwaitingReconcile,
} from "@tedix/db/queries/skill-runs/reports";
import { recordSkillRunOutcome } from "@tedix/db/queries/skill-usage";
import { logRuntimeFailure } from "./control-log";
import { skillRuntimeDb } from "./db";
import {
	mapRunAwaitingReconcile,
	mapSkillRunRow,
	mapSkillRunSnapshot,
	skillRunEnvironmentMatches,
	type SkillRunEnvironment,
	type SkillRunRow,
	type SkillRunSnapshot,
} from "./db-run-rows";
import { notifyWatchFinished } from "./watch-finished";

/** Insert a `skill_runs` row with an explicit pre-engine admission marker.
 *
 * Captures a frozen snapshot of the workflow source + SKILL.md +
 * revision + slug at dispatch time so the run loads exactly the code it
 * was started with, even if the skill is revised across hibernation
 * (step.waitForEvent / step.sleep). Snapshot fields are required by the
 * current dispatcher; null database values are treated as invalid runs.
 */
export async function createSkillRun(
	db: D1Database | DbClient,
	input: CreatePinnedSkillRunParams,
): Promise<void> {
	await createPinnedSkillRun(skillRuntimeDb(db), input);
}

/** Same snapshot insert, refused (false) once `cap.max` runs of the skill are open. */
export function createSkillRunWithinCap(
	db: D1Database | DbClient,
	input: CreatePinnedSkillRunParams,
	cap: { max: number; since: string },
): Promise<boolean> {
	return createPinnedSkillRunWithinCap(skillRuntimeDb(db), input, cap);
}

/** Load the pinned source, SKILL.md and slug. Invalid runs have no snapshot. */
export async function loadSkillRunSnapshot(
	db: D1Database | DbClient,
	runId: string,
): Promise<SkillRunSnapshot | null> {
	const row = await runReads.loadSkillRunSnapshotRow(skillRuntimeDb(db), runId);
	if (row && !row.workflow_source)
		row.workflow_source = await getPinnedSkillWorkflowSource(
			skillRuntimeDb(db),
			runId,
		);
	return mapSkillRunSnapshot(row);
}

export async function getSkillRun(
	db: D1Database | DbClient,
	runId: string,
	expectedEnvironment?: SkillRunEnvironment,
): Promise<SkillRunRow | null> {
	const row = await runReads.getSkillRunRow(skillRuntimeDb(db), runId);
	if (!row) return null;
	const run = mapSkillRunRow(row);
	if (
		expectedEnvironment &&
		!skillRunEnvironmentMatches(run.runtimeEnvironment, expectedEnvironment)
	) {
		return null;
	}
	return run;
}

/** Reserve a collision-free identity epoch before an explicit engine restart. */
export async function reserveSkillRunExecutionEpoch(
	db: D1Database | DbClient,
	runId: string,
	expectedExecutionEpoch: number,
	restartCommandId: string,
	previous?: Parameters<typeof runRestart.reserveSkillRunExecutionEpoch>[4],
): Promise<number | null> {
	return runRestart.reserveSkillRunExecutionEpoch(
		skillRuntimeDb(db),
		runId,
		expectedExecutionEpoch,
		restartCommandId,
		previous,
	);
}

/**
 * Persist a control state accepted by the Cloudflare Workflow engine. Pause,
 * resume, and cancel use a confirmed status read; restart uses the resolved
 * restart call plus its durable receipt and deliberately writes provisional
 * `queued` without trusting an immediate (possibly stale) terminal snapshot.
 * Restart clears stale terminal output/error data.
 */
export async function updateSkillRunAfterControl(
	db: D1Database | DbClient,
	runId: string,
	status: string,
	options: {
		restart?: boolean;
		clearRestartIntent?: boolean;
		expectedExecutionEpoch?: number;
		requireAdmissionMarker?: boolean;
		requireRestartIntent?: boolean;
	} = {},
): Promise<boolean> {
	return runMutations.updateSkillRunAfterControl(
		skillRuntimeDb(db),
		runId,
		status,
		options,
	);
}

/**
 * Release an accepted restart fence only after the new execution epoch has
 * produced durable start evidence. The epoch predicate prevents a late poll
 * from clearing a newer restart's intent.
 */
export async function clearSkillRunRestartIntent(
	db: D1Database | DbClient,
	runId: string,
	executionEpoch: number,
): Promise<boolean> {
	return runRestart.clearSkillRunRestartIntent(
		skillRuntimeDb(db),
		runId,
		executionEpoch,
	);
}

/**
 * Burn a verified no-start restart epoch as canceled after its exact durable
 * submission attempt has been canceled. The intent/command predicates make
 * this the final one-shot CAS in operator-abort recovery; retries recognize
 * the already-canceled row after this mutation rather than reopening it.
 */
export async function finalizeAbortedSkillRunRestart(
	db: D1Database | DbClient,
	runId: string,
	executionEpoch: number,
	restartCommandId: string,
): Promise<boolean> {
	return runRestart.finalizeAbortedSkillRunRestart(
		skillRuntimeDb(db),
		runId,
		executionEpoch,
		restartCommandId,
	);
}

/**
 * Reconcile a row to the engine-reported state. Sets `completed_at` /
 * `paused_at` based on transitions. Idempotent — callers can run this on a
 * cron without checking current status.
 */
export async function reconcileSkillRun(
	db: D1Database | DbClient,
	runId: string,
	patch: {
		status: string;
		result?: unknown;
		error?: string | null;
		expectedExecutionEpoch?: number;
	},
): Promise<boolean> {
	const now = new Date().toISOString();
	const isTerminal = ["completed", "failed", "canceled"].includes(patch.status);
	// RETURNING captures the execution epoch + restart intent ATOMICALLY with
	// the CAS so the terminal usage stamp below can be pinned to the epoch this
	// transition belongs to (an operator restart racing in between would
	// otherwise re-read a bumped epoch and mis-attribute the old outcome).
	const casRow = await runMutations.reconcileSkillRunRow(
		skillRuntimeDb(db),
		runId,
		patch,
		now,
	);
	const reconciled = casRow != null;
	// Every terminal completed/failed transition funnels through this CAS, so
	// this is the single choke point that stamps the canonical skill usage
	// ledger (skill_usage_events + success/failure counters). Idempotent per
	// (run, execution epoch); canceled and admission-marker (never-executed)
	// outcomes are skipped inside recordSkillRunOutcome. Stamping must never
	// break reconciliation, so failures only log.
	if (patch.status === "completed" || patch.status === "failed") {
		try {
			if (reconciled) {
				// Won the CAS: stamp pinned to the CAS-captured (status, epoch) so a
				// restart racing between the CAS and this stamp cannot shift the old
				// outcome onto the new epoch. If the restart intent was already
				// pending at CAS time, the outcome is superseded — skip.
				if (casRow.restart_requested_at == null) {
					await recordSkillRunOutcome(skillRuntimeDb(db), runId, {
						expected: {
							status: patch.status,
							executionEpoch: casRow.execution_epoch ?? 0,
						},
					});
				}
			} else {
				// Lost the CAS (row already terminal): self-heal backstop for the
				// crash-between-CAS-and-stamp window. The idempotent (run, epoch)
				// insert makes stamping observed terminal-but-unstamped state safe;
				// already-stamped rows no-op as duplicates and rows with a pending
				// restart intent are skipped inside recordSkillRunOutcome.
				await recordSkillRunOutcome(skillRuntimeDb(db), runId);
			}
		} catch (error) {
			logRuntimeFailure("workflow.skill_usage_stamp.failed", error, runId);
		}
	}
	// The dispatch rationale describes the whole workflow outcome, not merely
	// admission. Reconcile it at the same terminal CAS and attach the canonical
	// per-call receipts recorded by the workflow shim. This intentionally repairs
	// older dispatch rows that were prematurely closed as success.
	if (reconciled && isTerminal) {
		try {
			await reconcileSkillWorkflowDispatchRationale(skillRuntimeDb(db), {
				runId,
				status: patch.status as "completed" | "failed" | "canceled",
				error: patch.error,
				completedAt: now,
			});
		} catch (error) {
			logRuntimeFailure(
				"workflow.dispatch_rationale_reconciliation.failed",
				error,
				runId,
			);
		}
	}
	if (reconciled && isTerminal)
		await notifyWatchFinished(runId, {
			status: patch.status,
			output: patch.result,
			error: patch.error,
		});
	return reconciled;
}

/** Pending/running rows plus terminal rows with an unresolved restart intent. */
export async function listNonTerminalRuns(
	db: D1Database | DbClient,
	runtimeEnvironment: SkillRunEnvironment,
	limit = 50,
): Promise<
	Array<{
		runId: string;
		skillId: string;
		tediId: string;
		workflowInstanceId: string;
		organizationId: string;
		params: unknown;
		status: string;
		executionEpoch: number;
		restartRequestedAt: string | null;
		restartCommandId: string | null;
		admissionRecovery: boolean;
		startedAt: string | null;
	}>
> {
	const rows = await listSkillRunsAwaitingReconcile(
		skillRuntimeDb(db),
		runtimeEnvironment,
		limit,
	);
	return rows.map(mapRunAwaitingReconcile);
}

/** Advance the fair-scan cursor even when engine state did not change. */
export async function touchSkillRunReconciled(
	db: D1Database | DbClient,
	runId: string,
	executionEpoch: number,
): Promise<void> {
	return runMutations.touchSkillRunReconciled(
		skillRuntimeDb(db),
		runId,
		executionEpoch,
	);
}
