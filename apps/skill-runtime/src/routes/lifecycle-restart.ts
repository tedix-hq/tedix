import { skillRuntimeDb } from "../db";
import type { Context } from "hono";
import {
	type EngineStatusSnapshot,
	readEngineStatus,
	type RunStatus,
	workflowControlAdmissionConflict,
	workflowEpochConflict,
} from "../control-admission";
import { logControlFailure } from "../control-log";
import { type AppEnv, RestartRequestSchema } from "../control-requests";
import {
	getSkillRun,
	reserveSkillRunExecutionEpoch,
	updateSkillRunAfterControl,
} from "../db-runs";
import { skillRunEnvironment } from "../db-run-rows";
import { logRunEvent } from "../observability";
import { workflowEngineErrorText } from "../workflow-engine-error";
import {
	bindWorkflowRestartExecutionEpoch,
	claimWorkflowRestart,
	finalizeWorkflowRestart,
	WorkflowRestartConflictError,
} from "../workflow-restart-receipt";
import { ensureWorkflowRestartSubmissionAttempt } from "../workflow-submission";
import {
	abortUnknownRestart,
	retireUnstartedRestart,
} from "./lifecycle-restart-recovery";

/** Restart from the beginning or from a native Cloudflare step coordinate. */
export async function restartRun(c: Context<AppEnv>) {
	const parsed = RestartRequestSchema.safeParse(
		await c.req.json().catch(() => ({})),
	);
	if (!parsed.success) {
		return c.json(
			{ error: "invalid_request", issues: parsed.error.issues },
			400,
		);
	}
	if (
		(c.req.path === "/retire-unstarted-restart") !==
		parsed.data.retireUnstarted
	)
		return c.json(
			{ error: "workflow_restart_recovery_endpoint_mismatch" },
			400,
		);
	const run = await getSkillRun(
		skillRuntimeDb(),
		parsed.data.runId,
		skillRunEnvironment(c.env.ENVIRONMENT),
	);
	if (!run) return c.json({ error: "not_found" }, 404);
	const epochConflict = workflowEpochConflict(
		run,
		parsed.data.expectedExecutionEpoch,
	);
	if (epochConflict) return c.json(epochConflict, 409);
	const admissionConflict = workflowControlAdmissionConflict(run);
	if (admissionConflict) return c.json(admissionConflict, 409);
	if (!run.instanceId) return c.json({ error: "no_instance" }, 409);
	try {
		if (parsed.data.retireUnstarted) {
			return await retireUnstartedRestart(c, parsed.data, run, run.instanceId);
		}
		if (parsed.data.abortUnknown) {
			return await abortUnknownRestart(c, parsed.data, run, run.instanceId);
		}
		const handle = await c.env.WORKFLOWS.get(run.instanceId);
		const claim = await claimWorkflowRestart({
			db: skillRuntimeDb(),
			runId: run.runId,
			restartId: parsed.data.restartId,
			from: parsed.data.from,
		});
		if (claim.deduplicated) {
			if (claim.receipt.status === "rejected") {
				return c.json(
					{
						error: "workflow_restart_rejected",
						restartId: parsed.data.restartId,
						message:
							"this restart command was definitively rejected before the engine was invoked; use a new restartId after correcting the request",
					},
					409,
				);
			}
			const executionEpoch = claim.receipt.executionEpoch;
			const submissionReady = await ensureWorkflowRestartSubmissionAttempt({
				db: skillRuntimeDb(),
				runId: run.runId,
				organizationId: run.orgId,
				restartId: parsed.data.restartId,
				executionEpoch,
			});
			if (!submissionReady) {
				return c.json(
					{
						error: "workflow_restart_submission_pending",
						restartId: parsed.data.restartId,
						executionEpoch,
						message:
							"the engine accepted this restart but its durable submission attempt is not open yet; retry this restartId",
					},
					503,
				);
			}
			const current = await getSkillRun(skillRuntimeDb(), run.runId);
			if (!current || current.executionEpoch !== executionEpoch) {
				return c.json(
					{
						error: "workflow_restart_superseded",
						restartId: parsed.data.restartId,
						executionEpoch,
					},
					409,
				);
			}
			// An accepted receipt plus a still-open intent is the narrow crash window
			// after engine acceptance and before the run row reset. Repair only that
			// state; never erase a result that a later reconciler already settled.
			if (current.restartRequestedAt) {
				await updateSkillRunAfterControl(
					skillRuntimeDb(),
					run.runId,
					"queued",
					{
						restart: true,
						clearRestartIntent: false,
						expectedExecutionEpoch: executionEpoch,
						requireRestartIntent: true,
					},
				);
			}
			const repaired = await getSkillRun(skillRuntimeDb(), run.runId);
			return c.json({
				ok: true,
				runId: run.runId,
				workflowInstanceId: run.instanceId,
				action: "restart",
				restartId: parsed.data.restartId,
				from: parsed.data.from ?? null,
				executionEpoch,
				status: (repaired?.status ?? "queued") as RunStatus,
				engine: null,
				deduplicated: true,
				operationAttempts: 0,
				statusChecks: 0,
			});
		}

		let before: EngineStatusSnapshot;
		try {
			before = await readEngineStatus(handle);
		} catch (error) {
			await finalizeWorkflowRestart({
				db: skillRuntimeDb(),
				runId: run.runId,
				path: claim.path,
				restartId: parsed.data.restartId,
				from: parsed.data.from,
				pendingContent: claim.pendingContent,
				result: { status: "rejected" },
			});
			return c.json(
				{
					error: "workflow_restart_status_failed",
					message: error instanceof Error ? error.message : String(error),
					restartId: parsed.data.restartId,
				},
				502,
			);
		}
		if (before.status !== "complete" && before.status !== "errored") {
			await finalizeWorkflowRestart({
				db: skillRuntimeDb(),
				runId: run.runId,
				path: claim.path,
				restartId: parsed.data.restartId,
				from: parsed.data.from,
				pendingContent: claim.pendingContent,
				result: { status: "rejected" },
			});
			return c.json(
				{
					error: "workflow_not_restartable",
					message:
						"Cloudflare restarts are accepted only for completed or errored workflow instances",
					restartId: parsed.data.restartId,
					engineStatus: before.status,
				},
				409,
			);
		}

		const proposedExecutionEpoch = run.executionEpoch + 1;
		const boundPendingContent = await bindWorkflowRestartExecutionEpoch({
			db: skillRuntimeDb(),
			runId: run.runId,
			path: claim.path,
			pendingContent: claim.pendingContent,
			executionEpoch: proposedExecutionEpoch,
		});
		const executionEpoch = await reserveSkillRunExecutionEpoch(
			skillRuntimeDb(),
			run.runId,
			run.executionEpoch,
			parsed.data.restartId,
			{
				status: before.status === "errored" ? "failed" : "completed",
				startedAt: run.createdAt,
				completedAt: run.completedAt,
				error:
					before.status === "errored"
						? (workflowEngineErrorText(before.error) ?? run.error)
						: null,
			},
		);
		if (executionEpoch == null) {
			await finalizeWorkflowRestart({
				db: skillRuntimeDb(),
				runId: run.runId,
				path: claim.path,
				restartId: parsed.data.restartId,
				from: parsed.data.from,
				pendingContent: boundPendingContent,
				result: {
					status: "rejected",
					executionEpoch: proposedExecutionEpoch,
				},
			});
			return c.json(
				{
					error: "workflow_restart_in_progress",
					restartId: parsed.data.restartId,
					message:
						"another restart has an unresolved intent; inspect its control receipt before taking another action",
				},
				409,
			);
		}

		try {
			// Restart is intentionally invoked once. A transport exception is
			// ambiguous and must never trigger a blind second engine operation.
			await handle.restart({ from: parsed.data.from });
		} catch (error) {
			await finalizeWorkflowRestart({
				db: skillRuntimeDb(),
				runId: run.runId,
				path: claim.path,
				restartId: parsed.data.restartId,
				from: parsed.data.from,
				pendingContent: boundPendingContent,
				result: { status: "unknown", executionEpoch },
			}).catch((receiptError) =>
				logControlFailure("restart_receipt", receiptError, run.runId),
			);
			const message = error instanceof Error ? error.message : String(error);
			return c.json(
				{
					error: "workflow_restart_ambiguous",
					message,
					restartId: parsed.data.restartId,
					executionEpoch,
				},
				502,
			);
		}

		await finalizeWorkflowRestart({
			db: skillRuntimeDb(),
			runId: run.runId,
			path: claim.path,
			restartId: parsed.data.restartId,
			from: parsed.data.from,
			pendingContent: boundPendingContent,
			result: { status: "accepted", executionEpoch },
		});
		const submissionReady = await ensureWorkflowRestartSubmissionAttempt({
			db: skillRuntimeDb(),
			runId: run.runId,
			organizationId: run.orgId,
			restartId: parsed.data.restartId,
			executionEpoch,
		});
		if (!submissionReady) {
			return c.json(
				{
					error: "workflow_restart_submission_pending",
					restartId: parsed.data.restartId,
					executionEpoch,
					message:
						"the engine accepted the restart but its durable submission attempt could not be opened; retry this restartId",
				},
				503,
			);
		}
		// A resolved native restart call is acceptance. Reset the prior terminal
		// projection and return queued; an immediate status read can still be the
		// pre-restart terminal snapshot, so reconciliation is deliberately async.
		await updateSkillRunAfterControl(skillRuntimeDb(), run.runId, "queued", {
			restart: true,
			clearRestartIntent: false,
			expectedExecutionEpoch: executionEpoch,
			requireRestartIntent: true,
		});
		const restartedRun = await getSkillRun(skillRuntimeDb(), run.runId);
		logRunEvent("run.restarted", {
			runId: run.runId,
			workflowInstanceId: run.instanceId,
			previousStatus: run.status,
			status: (restartedRun?.status ?? "queued") as RunStatus,
		});
		return c.json({
			ok: true,
			runId: run.runId,
			workflowInstanceId: run.instanceId,
			action: "restart",
			restartId: parsed.data.restartId,
			from: parsed.data.from ?? null,
			executionEpoch,
			status: (restartedRun?.status ?? "queued") as RunStatus,
			engine: null,
			deduplicated: false,
			operationAttempts: 1,
			statusChecks: 0,
		});
	} catch (error) {
		if (error instanceof WorkflowRestartConflictError) {
			return c.json(
				{
					error: error.code,
					message: error.message,
					receiptStatus: error.receiptStatus ?? null,
				},
				409,
			);
		}
		const message = error instanceof Error ? error.message : String(error);
		logControlFailure("restart", error, run.runId);
		return c.json({ error: "workflow_restart_failed", message }, 502);
	}
}
