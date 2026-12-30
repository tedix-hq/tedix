import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import type { SkillRun } from "@tedix/db/schema/cognitive";
import {
	isPendingSkillWorkflowAdmission,
	kernelRunStatusToSubmissionOutcome,
	recordTediSubmissionStarted,
	restartTediSubmissionAttempt,
	settleTediSubmission,
} from "../../../kernel/runtime-submission-bridge";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { callSkillRuntime } from "../../../services/skill-runtime-client";
import { episodeTraceId } from "../../episode-trace";
import type { BaseContext } from "../../orpc";
import {
	createSkillRunFailedWorkItem,
	recordSkillRunEvent,
} from "@tedix/db/queries/skill-runs/terminal";
import { captureSkillRunCostSummary } from "./run-reconciliation-helpers";
import type { SkillRuntimeStatusResponse } from "./shared";

/**
 * Reconcile one skill run's D1 row (and its tedi-submission ledger) against the
 * live Cloudflare Workflows engine state. This is the single reconcile core:
 * `runWorkflowStatus` runs it on every read, and `runWorkflowHistory` runs it
 * bounded over non-terminal rows so run lists never keep showing a stale
 * "running" for runs nobody individually inspected (e.g. unattended cron
 * dispatches). Fail-soft: an engine/read failure returns the original row with
 * engine null.
 */
export async function reconcileSkillRunWithEngine(
	context: BaseContext,
	orgId: string,
	run: SkillRun,
	logPrefix = "skills.runWorkflowStatus",
): Promise<{ run: SkillRun; engine: Record<string, unknown> | null }> {
	if (run.workflowRetiredAt || run.status === "skipped") {
		return { run, engine: null };
	}
	const existingOutcome =
		run.restartRequestedAt || isPendingSkillWorkflowAdmission(run)
			? null
			: kernelRunStatusToSubmissionOutcome(run.status);
	if (existingOutcome) {
		await settleTediSubmission(context.db, {
			runId: run.id,
			organizationId: orgId,
			outcome: existingOutcome,
			error: run.status === "failed" ? run.error : null,
			expectedWorkflowExecutionEpoch: run.executionEpoch ?? 0,
		});
	}

	try {
		const remote = await callSkillRuntime<SkillRuntimeStatusResponse>(
			context,
			"/status",
			{ workflowInstanceId: run.workflowInstanceId, runId: run.id },
		);
		if (remote.restartId && remote.executionEpoch != null) {
			await restartTediSubmissionAttempt(context.db, {
				runId: run.id,
				organizationId: orgId,
				tediId: run.tediId,
				restartId: remote.restartId,
				executionEpoch: remote.executionEpoch,
			});
		} else if (!kernelRunStatusToSubmissionOutcome(remote.status)) {
			try {
				await recordTediSubmissionStarted(context.db, {
					runId: run.id,
					organizationId: orgId,
					tediId: run.tediId,
					sourceKind: "skill_workflow",
				});
			} catch (error) {
				console.warn(
					`[${logPrefix}] active submission reconciliation failed for ${run.id}`,
					{ exception: safeExceptionTopology(error) },
				);
			}
		}
		const remoteOutcome = kernelRunStatusToSubmissionOutcome(remote.status);
		const settlementRun = remoteOutcome
			? await getSkillRun(context.db, run.id, orgId, context.env.ENVIRONMENT)
			: null;
		if (
			remoteOutcome &&
			settlementRun &&
			!settlementRun.restartRequestedAt &&
			!isPendingSkillWorkflowAdmission(settlementRun)
		) {
			await settleTediSubmission(context.db, {
				runId: run.id,
				organizationId: orgId,
				outcome: remoteOutcome,
				error: remote.status === "failed" ? remote.error : null,
				expectedWorkflowExecutionEpoch:
					remote.executionEpoch ?? run.executionEpoch ?? 0,
			});
		}
		if (
			(remote.status === "completed" || remote.status === "failed") &&
			run.tediId
		) {
			const error = run.error ?? remote.error;
			const text =
				typeof error === "string"
					? error
					: error == null
						? null
						: JSON.stringify(error);
			const observation = {
				orgId,
				run,
				createdBy: run.createdBy,
				epoch: remote.executionEpoch ?? run.executionEpoch ?? 0,
				errorPreview: text?.slice(0, 500) || null,
				observedAt: remote.completedAt ?? new Date().toISOString(),
			};
			const reports: Promise<unknown>[] = [];
			if (remote.status !== run.status)
				reports.push(
					recordSkillRunEvent(context.db, {
						...observation,
						status: remote.status,
						traceId: episodeTraceId(context.headers) ?? undefined,
					}),
				);
			// A later read can repair a missed alert without reopening triaged Work.
			if (remote.status === "failed")
				reports.push(createSkillRunFailedWorkItem(context, observation));
			for (const report of reports) {
				const done = report.catch((error) =>
					console.warn("[CognitiveBridge] skill outcome reporting failed", {
						exception: safeExceptionTopology(error),
					}),
				);
				if (context.waitUntil) context.waitUntil(done);
				else await done;
			}
		}
		// Reconcile recovery on every completed observation, not only the first
		// status transition. The runtime may have persisted the terminal D1 row
		// before this API read, and existing successful runs must be able to heal
		// alerts minted before this lifecycle was deployed.
		// Even when the status string is unchanged, /status may have repaired an
		// accepted restart's provisional row or settled a fast new epoch. Re-read
		// the shared D1 row so stale terminal output/intent never leaks back.
		const refreshed = await getSkillRun(
			context.db,
			run.id,
			orgId,
			context.env.ENVIRONMENT,
		);
		const currentRun = (refreshed ?? run) as SkillRun;
		const retired = Boolean(currentRun.workflowRetiredAt);
		return {
			run: await captureSkillRunCostSummary(context, orgId, currentRun),
			engine: retired ? null : (remote.engine ?? null),
		};
	} catch (err) {
		console.warn(`[${logPrefix}] refresh failed for ${run.id}`, {
			exception: safeExceptionTopology(err),
		});
	}

	// Engine refresh failed, but a terminal D1 row can still receive its
	// first-observation cost rollup from durable evidence (fail-soft inside).
	return {
		run: await captureSkillRunCostSummary(context, orgId, run),
		engine: null,
	};
}
