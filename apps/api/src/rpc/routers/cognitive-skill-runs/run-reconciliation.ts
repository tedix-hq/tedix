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
import { insertRuntimeEvent } from "../cognitive-runtime/events-policy";
import {
	captureSkillRunCostSummary,
	createSkillRunFailedWorkItem,
} from "./run-reconciliation-helpers";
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
	if (
		run.workflowRetiredAt ||
		run.error === "REVOKED" ||
		run.error?.startsWith("REVOKED:")
	) {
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
		if (remote.status !== run.status) {
			// Cognitive-event bridge — a completed skill run is the tedi
			// "using" a skill; surface it on the runtime spine. Terminal success
			// only, tedi-scoped, best-effort.
			if (remote.status === "completed" && run.tediId) {
				const episodeTrace = episodeTraceId(context.headers);
				context.waitUntil?.(
					insertRuntimeEvent(context, {
						organizationId: orgId,
						tediId: run.tediId,
						kind: "skill.used",
						...(episodeTrace
							? { runtimeMetadata: { traceId: episodeTrace } }
							: {}),
						payload: {
							skillRunId: run.id,
							skillId: run.skillId,
							skillSlug: run.skillSlug ?? null,
							workflowInstanceId: run.workflowInstanceId ?? null,
						},
						createdAt: remote.completedAt ?? new Date().toISOString(),
					}).catch((err) =>
						console.warn("[CognitiveBridge] skill.used emit failed", {
							exception: safeExceptionTopology(err),
						}),
					),
				);
			}
			// Emit the runtime event only on the first observed status transition.
			// The human-facing alert is reconciled separately below because the
			// runtime may have persisted the failed D1 status before this API read.
			if (remote.status === "failed" && run.tediId) {
				const episodeTrace = episodeTraceId(context.headers);
				const errorText =
					typeof remote.error === "string"
						? remote.error
						: remote.error != null
							? JSON.stringify(remote.error)
							: null;
				const errorPreview = errorText ? errorText.slice(0, 500) : null;
				const observedAt = remote.completedAt ?? new Date().toISOString();
				context.waitUntil?.(
					insertRuntimeEvent(context, {
						organizationId: orgId,
						tediId: run.tediId,
						kind: "skill.failed",
						...(episodeTrace
							? { runtimeMetadata: { traceId: episodeTrace } }
							: {}),
						payload: {
							skillRunId: run.id,
							skillId: run.skillId,
							skillSlug: run.skillSlug ?? null,
							workflowInstanceId: run.workflowInstanceId ?? null,
							error: errorPreview,
						},
						createdAt: observedAt,
					}).catch((err) =>
						console.warn("[CognitiveBridge] skill.failed emit failed", {
							exception: safeExceptionTopology(err),
						}),
					),
				);
			}
		}
		// Reconcile the human alert on every failed observation, not only on a
		// status transition. The skill runtime writes the shared D1 row before an
		// API reader may observe it, so `remote.status === run.status === failed`
		// is normal. The deterministic sourceIntentId makes this safe to repeat.
		if (remote.status === "failed" && run.tediId) {
			const remoteErrorText =
				typeof remote.error === "string"
					? remote.error
					: remote.error != null
						? JSON.stringify(remote.error)
						: null;
			// The runtime may omit an error from a later status observation after
			// persisting it to the shared run row. Classify from that durable value
			// before falling back to the observation so competing readers retain the
			// same per-skill source intent.
			const errorText = run.error ?? remoteErrorText;
			const alert = createSkillRunFailedWorkItem(context, {
				orgId,
				run,
				errorPreview: errorText ? errorText.slice(0, 500) : null,
				observedAt: remote.completedAt ?? new Date().toISOString(),
			}).catch((err) =>
				console.warn("[CognitiveBridge] skill.failed work-item alert failed", {
					exception: safeExceptionTopology(err),
				}),
			);
			if (context.waitUntil) context.waitUntil(alert);
			else await alert;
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
		const retired = Boolean(
			currentRun.workflowRetiredAt ||
			currentRun.error === "REVOKED" ||
			currentRun.error?.startsWith("REVOKED:"),
		);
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
