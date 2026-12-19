/// <reference path="../../worker-configuration.d.ts" />
/**
 * Daily retention maintenance + catalog integrity + Claude registry sync +
 * flywheel/steward sweeps + weekly growth snapshots.
 *
 * The work is a list of named steps run one after another under one time
 * budget. On an overloaded database the whole run used to outlive the
 * scheduled invocation and was cut off before it recorded a finish (16-20
 * Nov 2026). Now:
 * - each step gets at most RETENTION_CLEANUP_STEP_CAP_MS and never more than
 *   the time left; a step that runs over is left behind and marked timed out;
 * - a step is not started when less than RETENTION_CLEANUP_MIN_STEP_MS is
 *   left; it is marked skipped;
 * - a step that throws is logged and marked failed; later steps still run;
 * - the first step that did not finish tonight runs first tomorrow (kept in
 *   platform_cron_checkpoints), so every step gets its turn;
 * - the function always returns, so the receipt always records a finish with
 *   the skipped, timed-out and failed steps in affected_row_counts.
 *
 * Each table's retention is one step. To turn a delete into a move to the
 * logs database, replace that step's `run`; the runner does not care what a
 * step does.
 */

import { coreDb } from "@tedix/db/core-store/scope";
import type { DbClient } from "@tedix/db/client";
import {
	safeErrorClassification,
	safeExceptionTopology,
} from "../lib/safe-log-metadata";
import { withOverloadBackoff } from "../services/d1-retention-archive-chunks";
import { catalogRetentionSteps } from "./retention-steps-catalog";
import { runtimeRetentionSteps } from "./retention-steps-runtime";
import { workRetentionSteps } from "./retention-steps-work";
import { withTimeout } from "./retention-summary";

/**
 * A Cloudflare scheduled invocation may run 15 minutes of wall time, and the
 * D1 retention tick runs its archive steps first. Nine minutes of daily steps,
 * never past 13 minutes after the scheduled time, leaves room for the
 * receipt.
 */
export const RETENTION_CLEANUP_BUDGET_MS = 9 * 60_000;
export const RETENTION_CLEANUP_LATEST_FINISH_AFTER_SCHEDULE_MS = 13 * 60_000;
export const RETENTION_CLEANUP_STEP_CAP_MS = 3 * 60_000;
export const RETENTION_CLEANUP_MIN_STEP_MS = 15_000;
/**
 * Pause between steps. Back to back, the steps refused each other and the
 * receipt write as "D1 overloaded" (21 Nov 2026: 8 of 29 steps failed in
 * 11 s and the run never recorded its finish).
 */
export const RETENTION_CLEANUP_STEP_PAUSE_MS = 1_000;
/** platform_cron_checkpoints row naming the step to start with next time. */
export const RETENTION_CLEANUP_CHECKPOINT_ID = "retention-cleanup:next-step";

const CHECKPOINT_IO_TIMEOUT_MS = 10_000;

export interface RetentionStepContext {
	/** Epoch ms after which a step that loops should stop early. */
	deadlineMs: number;
}

export interface RetentionStep {
	id: string;
	run: (
		context: RetentionStepContext,
	) => Promise<Record<string, number> | void>;
}

export interface RetentionStepRunResult {
	counts: Record<string, number>;
	/** Step to start with next time: the first one that did not finish. */
	nextStepId: string;
}

type Outcome = "completed" | "failed" | "timedOut" | "skipped";

/**
 * Run steps in order starting at `firstStepId` (wrapping around), each
 * isolated and time-boxed. Never throws.
 */
export async function runRetentionSteps(
	steps: RetentionStep[],
	options: {
		deadlineMs: number;
		firstStepId?: string | null;
		stepCapMs?: number;
		minStepMs?: number;
		pauseMs?: number;
		now?: () => number;
	},
): Promise<RetentionStepRunResult> {
	const now = options.now ?? Date.now;
	const stepCapMs = options.stepCapMs ?? RETENTION_CLEANUP_STEP_CAP_MS;
	const minStepMs = options.minStepMs ?? RETENTION_CLEANUP_MIN_STEP_MS;
	const pauseMs = options.pauseMs ?? RETENTION_CLEANUP_STEP_PAUSE_MS;
	const start = Math.max(
		0,
		steps.findIndex((step) => step.id === options.firstStepId),
	);
	const ordered = [...steps.slice(start), ...steps.slice(0, start)];
	const outcomes: Array<[string, Outcome]> = [];
	const stepCounts: Record<string, number> = {};

	for (const [index, step] of ordered.entries()) {
		if (index > 0 && pauseMs > 0)
			await new Promise((resolve) => setTimeout(resolve, pauseMs));
		const remaining = options.deadlineMs - now();
		if (remaining < minStepMs) {
			outcomes.push([step.id, "skipped"]);
			continue;
		}
		const stepDeadline = now() + Math.min(stepCapMs, remaining);
		try {
			const result = await withTimeout(
				withOverloadBackoff(
					() => step.run({ deadlineMs: stepDeadline }),
					stepDeadline,
				),
				stepDeadline - now(),
			);
			if (result === "timeout") {
				outcomes.push([step.id, "timedOut"]);
				console.error(
					JSON.stringify({
						event: "retention_cleanup.step_timed_out",
						step: step.id,
					}),
				);
				continue;
			}
			Object.assign(stepCounts, result.value ?? {});
			outcomes.push([step.id, "completed"]);
		} catch (stepError) {
			outcomes.push([step.id, "failed"]);
			console.error(
				JSON.stringify({
					event: "retention_cleanup.step_failed",
					step: step.id,
					exception: safeExceptionTopology(stepError),
					...safeErrorClassification(stepError),
				}),
			);
		}
	}

	const tally = (outcome: Outcome) =>
		outcomes.filter(([, value]) => value === outcome).length;
	// Markers first: the receipt keeps only its first 32 keys.
	const counts: Record<string, number> = {
		stepsCompleted: tally("completed"),
		stepsFailed: tally("failed"),
		stepsTimedOut: tally("timedOut"),
		stepsSkipped: tally("skipped"),
	};
	for (const [id, outcome] of outcomes) {
		if (outcome !== "completed") counts[`${outcome}:${id}`] = 1;
	}
	Object.assign(counts, stepCounts);
	const unfinished = outcomes.find(
		([, outcome]) => outcome === "timedOut" || outcome === "skipped",
	);
	return {
		counts,
		nextStepId: unfinished?.[0] ?? steps[0]?.id ?? "",
	};
}

export async function runRetentionMaintenance(
	env: CloudflareEnv,
	event: ScheduledController,
	runId: string,
	pauseMs = RETENTION_CLEANUP_STEP_PAUSE_MS,
): Promise<Record<string, number>> {
	const startedMs = Date.now();
	const latestFinishMs =
		event.scheduledTime + RETENTION_CLEANUP_LATEST_FINISH_AFTER_SCHEDULE_MS;
	// A scheduled time long past (a manual replay) does not shorten the run.
	const deadlineMs =
		startedMs - event.scheduledTime < 15 * 60_000
			? Math.min(startedMs + RETENTION_CLEANUP_BUDGET_MS, latestFinishMs)
			: startedMs + RETENTION_CLEANUP_BUDGET_MS;
	console.log(`[Scheduled] Running retention cleanup (${runId})`);
	const db = coreDb(env);
	const scheduledDate = new Date(event.scheduledTime);
	const checkpoints =
		await import("@tedix/db/queries/platform-cron-executions/checkpoints");

	let firstStepId: string | null = null;
	try {
		const read = await withTimeout(
			checkpoints.getPlatformCronCheckpoint(
				db,
				RETENTION_CLEANUP_CHECKPOINT_ID,
			),
			CHECKPOINT_IO_TIMEOUT_MS,
		);
		if (read !== "timeout") firstStepId = read.value;
	} catch (checkpointReadError) {
		console.warn(
			"[Scheduled] Retention cleanup checkpoint read failed (non-fatal):",
			safeExceptionTopology(checkpointReadError),
		);
	}

	const steps = retentionCleanupSteps(env, event, runId, db, scheduledDate);
	const { counts, nextStepId } = await runRetentionSteps(steps, {
		deadlineMs,
		firstStepId,
		pauseMs,
	});

	if (nextStepId !== firstStepId) {
		try {
			await withTimeout(
				checkpoints.putPlatformCronCheckpoint(
					db,
					RETENTION_CLEANUP_CHECKPOINT_ID,
					nextStepId,
				),
				CHECKPOINT_IO_TIMEOUT_MS,
			);
		} catch (checkpointWriteError) {
			console.warn(
				"[Scheduled] Retention cleanup checkpoint write failed (non-fatal):",
				safeExceptionTopology(checkpointWriteError),
			);
		}
	}

	console.log(
		JSON.stringify({
			event: "retention_cleanup.run",
			runId,
			startedAt: firstStepId ?? steps[0]?.id,
			nextStepId,
			durationMs: Date.now() - startedMs,
			...counts,
		}),
	);
	return counts;
}

export interface RetentionCleanupContext {
	env: CloudflareEnv;
	event: ScheduledController;
	runId: string;
	db: DbClient;
	scheduledDate: Date;
}

function retentionCleanupSteps(
	env: CloudflareEnv,
	event: ScheduledController,
	runId: string,
	db: DbClient,
	scheduledDate: Date,
): RetentionStep[] {
	const context = { env, event, runId, db, scheduledDate };
	const runtime = runtimeRetentionSteps(context);
	const catalog = catalogRetentionSteps(context);
	// Preserve the order used by saved checkpoints and the daily time budget.
	return [
		...runtime.receiptsAndResults,
		catalog.snapshots,
		runtime.abandonedCron,
		...catalog.healthAndChanges,
		...runtime.runtimeHistory,
		...catalog.driftAndLifecycle,
		...workRetentionSteps(context),
		runtime.auditExport,
	];
}
