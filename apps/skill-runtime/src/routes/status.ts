import { skillRuntimeDb } from "../db";
import type { Hono } from "hono";
import { logRuntimeFailure } from "../control-log";
import {
	clearSkillRunRestartIntent,
	getSkillRun,
	reconcileSkillRun,
	updateSkillRunAfterControl,
} from "../db-runs";
import { skillRunEnvironment } from "../db-run-rows";
import { logRunEvent } from "../observability";
import { isWorkflowInstanceMissing } from "../reconciler";
import { isAdmissionCreateFailureMarker } from "../workflow-admission";
import {
	type WorkflowEngineErrorValue,
	workflowEngineErrorMessage,
	workflowEngineErrorText,
} from "../workflow-engine-error";
import { mapWorkflowEngineStatus } from "../workflow-engine-status";
import {
	fingerprintRawEmptyWorkflowError,
	fingerprintWorkflowError,
	fingerprintWorkflowOutput,
	getWorkflowExecutionEpochOutcome,
	hasWorkflowExecutionEpochStarted,
} from "../workflow-execution-epoch";
import { workflowRestartBarrierState } from "../workflow-restart";
import { resolveAcceptedWorkflowRestart } from "../workflow-restart-receipt";
import {
	ensureWorkflowRestartSubmissionAttempt,
	settleWorkflowSubmissionBeforeTerminal,
} from "../workflow-submission";
import { StatusRequestSchema, type AppEnv } from "../control-requests";
import {
	type RunStatus,
	workflowControlRetiredConflict,
} from "../control-admission";

export function registerStatusRoutes(app: Hono<AppEnv>) {
	/**
	 * POST /status
	 * Reconcile the run row against the workflow engine and return the
	 * caller-facing status shape: { status, result?, error?, completedAt?,
	 * pausedAt? }. Reconcile-on-read keeps individual lookups fresh between
	 * cron ticks.
	 */
	app.post("/status", async (c) => {
		const body = await c.req.json().catch(() => ({}));
		const parsed = StatusRequestSchema.safeParse(body);
		if (!parsed.success) {
			return c.json({ error: "invalid_request" }, 400);
		}
		const run = await getSkillRun(
			skillRuntimeDb(),
			parsed.data.runId,
			skillRunEnvironment(c.env.ENVIRONMENT),
		);
		if (!run) return c.json({ error: "not_found" }, 404);
		if (workflowControlRetiredConflict(run)) {
			return c.json({
				status: run.status as RunStatus,
				result: null,
				error: run.error,
				completedAt: run.completedAt,
				pausedAt: run.pausedAt,
				executionEpoch: run.executionEpoch,
				restartId: null,
				engine: null,
			});
		}

		const TERMINAL: RunStatus[] = ["completed", "failed", "canceled"];
		let status = run.status as RunStatus;
		let result: unknown = null;
		let error: string | null = null;
		let completedAt: string | null = null;
		let pausedAt: string | null = null;
		const executionEpochStarted = run.restartRequestedAt
			? await hasWorkflowExecutionEpochStarted(
					skillRuntimeDb(),
					run.runId,
					run.executionEpoch,
				)
			: false;
		const acceptedRestart =
			run.executionEpoch > 0
				? await resolveAcceptedWorkflowRestart({
						db: skillRuntimeDb(),
						runId: run.runId,
						executionEpoch: run.executionEpoch,
						restartCommandId: run.restartCommandId,
						executionEpochStarted,
					})
				: null;
		if (run.restartRequestedAt && acceptedRestart) {
			const submissionReady = await ensureWorkflowRestartSubmissionAttempt({
				db: skillRuntimeDb(),
				runId: run.runId,
				organizationId: run.orgId,
				restartId: acceptedRestart.restartId,
				executionEpoch: run.executionEpoch,
			});
			if (!submissionReady) {
				return c.json({
					status: "queued" as RunStatus,
					result: null,
					error: null,
					completedAt: null,
					pausedAt: null,
					executionEpoch: run.executionEpoch,
					restartId: acceptedRestart.restartId,
					engine: null,
				});
			}
			const staged = await updateSkillRunAfterControl(
				skillRuntimeDb(),
				run.runId,
				"queued",
				{
					restart: true,
					clearRestartIntent: false,
					expectedExecutionEpoch: run.executionEpoch,
					requireRestartIntent: true,
				},
			);
			if (!staged) {
				const current = await getSkillRun(skillRuntimeDb(), run.runId);
				if (!current) return c.json({ error: "not_found" }, 404);
				return c.json({
					status: current.status as RunStatus,
					result: null,
					error: null,
					completedAt: current.completedAt,
					pausedAt: current.pausedAt,
					executionEpoch: current.executionEpoch,
					restartId: null,
					engine: null,
				});
			}
			status = "queued";
		}

		// `engine` is Cloudflare's lifecycle snapshot (status/error/output), not a
		// step timeline. Agent-readable step/attempt/call inspection comes from the
		// durable Tedix artifacts recorded by the dispatch shim.
		let engineSnapshot: Record<string, unknown> | null = null;

		if (run.instanceId) {
			try {
				// Instances expire after the engine's retention window, while the D1
				// row stays. A missing instance leaves the row as the answer; the cron
				// reconciler ends a still-active run whose engine is gone.
				const engine = (await c.env.WORKFLOWS.get(run.instanceId)
					.then((handle) => handle.status())
					.catch((lookupError: unknown) => {
						if (!isWorkflowInstanceMissing(lookupError)) throw lookupError;
						logRunEvent("run.engine_instance_missing", {
							runId: run.runId,
							workflowInstanceId: run.instanceId,
							status: run.status,
							executionEpoch: run.executionEpoch,
						});
						return null;
					})) as {
					status?: string;
					output?: unknown;
					error?: WorkflowEngineErrorValue;
				} | null;
				engineSnapshot = engine as unknown as Record<string, unknown> | null;
				const mapped = engine ? mapWorkflowEngineStatus(engine.status) : null;
				if (engine && mapped) {
					// The fingerprint uses the engine message (or snapshot fallback).
					// The persisted text also carries the thrown type name.
					const errMsg = workflowEngineErrorMessage(engine.error);
					const errText = workflowEngineErrorText(engine.error);
					if (isAdmissionCreateFailureMarker(run)) {
						// An accepted engine may finish before the admission-marker clear is
						// durably observed. Move that exact marker to a non-terminal state
						// before settlement/projection; the marker CAS prevents a late status
						// observer from resetting truth already committed by another observer.
						const admissionStatus = [
							"completed",
							"failed",
							"canceled",
						].includes(mapped)
							? "running"
							: mapped;
						const stagedAdmission = await updateSkillRunAfterControl(
							skillRuntimeDb(),
							run.runId,
							admissionStatus,
							{
								restart: true,
								expectedExecutionEpoch: run.executionEpoch,
								requireAdmissionMarker: true,
							},
						);
						if (!stagedAdmission) {
							const current = await getSkillRun(skillRuntimeDb(), run.runId);
							if (!current) return c.json({ error: "not_found" }, 404);
							return c.json({
								status: current.status as RunStatus,
								result: null,
								error: current.error,
								completedAt: current.completedAt,
								pausedAt: current.pausedAt,
								executionEpoch: current.executionEpoch,
								restartId: null,
								engine: engineSnapshot,
							});
						}
						status = admissionStatus;
					}
					const engineTerminalFingerprint =
						mapped === "completed"
							? await fingerprintWorkflowOutput(engine.output)
							: mapped === "failed"
								? await fingerprintWorkflowError(errMsg)
								: null;
					let restartBarrier = workflowRestartBarrierState({
						restartRequestedAt: run.restartRequestedAt,
						acceptedRestart,
						engineStatus: mapped,
						executionEpochOutcome: null,
						engineTerminalFingerprint,
					});
					if (run.restartRequestedAt && acceptedRestart) {
						const executionEpochOutcome =
							await getWorkflowExecutionEpochOutcome(
								skillRuntimeDb(),
								run.runId,
								run.executionEpoch,
							);
						restartBarrier = workflowRestartBarrierState({
							restartRequestedAt: run.restartRequestedAt,
							acceptedRestart,
							engineStatus: mapped,
							executionEpochOutcome,
							engineTerminalFingerprint,
							rawEmptyErrorFingerprint: await fingerprintRawEmptyWorkflowError(
								engine.error,
							),
						});
						if (restartBarrier === "released") {
							const cleared = await clearSkillRunRestartIntent(
								skillRuntimeDb(),
								run.runId,
								run.executionEpoch,
							);
							if (!cleared) {
								const current = await getSkillRun(skillRuntimeDb(), run.runId);
								if (
									!current ||
									current.executionEpoch !== run.executionEpoch ||
									current.restartRequestedAt
								) {
									restartBarrier = "blocked";
								}
							}
						}
					}
					if (restartBarrier === "blocked") {
						logRunEvent("run.restart_fenced", {
							runId: run.runId,
							workflowInstanceId: run.instanceId,
							status: mapped,
							executionEpoch: run.executionEpoch,
						});
					} else if (mapped !== status) {
						const terminalMapped =
							mapped === "completed" ||
							mapped === "failed" ||
							mapped === "canceled"
								? mapped
								: null;
						const terminalSubmissionReady = terminalMapped
							? await settleWorkflowSubmissionBeforeTerminal({
									db: skillRuntimeDb(),
									runId: run.runId,
									organizationId: run.orgId,
									executionEpoch: run.executionEpoch,
									status: terminalMapped,
									error: errText,
								})
							: true;
						if (!terminalSubmissionReady) {
							logRunEvent("run.terminal_submission_pending", {
								runId: run.runId,
								workflowInstanceId: run.instanceId,
								status: mapped,
								executionEpoch: run.executionEpoch,
							});
						} else {
							const applied = await reconcileSkillRun(
								skillRuntimeDb(),
								run.runId,
								{
									status: mapped,
									result: mapped === "completed" ? engine.output : undefined,
									error: mapped === "failed" ? errText : null,
									expectedExecutionEpoch: run.executionEpoch,
								},
							);
							if (!applied) {
								const current = await getSkillRun(skillRuntimeDb(), run.runId);
								if (!current) return c.json({ error: "not_found" }, 404);
								return c.json({
									status: current.status as RunStatus,
									result: null,
									error: null,
									completedAt: current.completedAt,
									pausedAt: current.pausedAt,
									executionEpoch: current.executionEpoch,
									restartId: null,
									engine: engineSnapshot,
								});
							}
							logRunEvent("run.reconciled", {
								runId: run.runId,
								workflowInstanceId: run.instanceId,
								previousStatus: status,
								status: mapped,
								error: mapped === "failed" ? errText : null,
							});
							status = mapped;
							if (mapped === "completed") result = engine.output;
							if (mapped === "failed") error = errText;
						}
					}
				}
			} catch (err) {
				logRuntimeFailure(
					"workflow.status_confirmation.failed",
					err,
					run.runId,
				);
			}
		}

		if (TERMINAL.includes(status)) {
			const fresh = await getSkillRun(skillRuntimeDb(), run.runId);
			completedAt = fresh?.completedAt ?? null;
			pausedAt = fresh?.pausedAt ?? null;
		}

		return c.json({
			status,
			result,
			error,
			completedAt,
			pausedAt,
			executionEpoch: run.executionEpoch,
			restartId: acceptedRestart?.restartId ?? null,
			engine: engineSnapshot,
		});
	});
}
