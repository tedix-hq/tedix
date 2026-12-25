import { skillRuntimeDb } from "../db";
import type { Context } from "hono";
import {
	invokeControlWithConfirmation,
	readEngineStatus,
	workflowControlAdmissionConflict,
	workflowControlRestartConflict,
	workflowControlRetiredConflict,
	workflowEpochConflict,
} from "../control-admission";
import { logControlFailure } from "../control-log";
import {
	type AppEnv,
	CancelRequestSchema,
	ControlRequestSchema,
} from "../control-requests";
import {
	getSkillRun,
	reconcileSkillRun,
	updateSkillRunAfterControl,
} from "../db-runs";
import { skillRunEnvironment } from "../db-run-rows";
import { logRunEvent } from "../observability";
import { workflowEngineErrorText } from "../workflow-engine-error";
import { mapWorkflowEngineStatus } from "../workflow-engine-status";
import { settleWorkflowSubmissionBeforeTerminal } from "../workflow-submission";

/** Pause a live instance using Cloudflare's native Workflow control API. */
export async function pauseRun(c: Context<AppEnv>) {
	const parsed = ControlRequestSchema.safeParse(
		await c.req.json().catch(() => ({})),
	);
	if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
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
	const retiredConflict = workflowControlRetiredConflict(run);
	if (retiredConflict) return c.json(retiredConflict, 409);
	const restartConflict = workflowControlRestartConflict(run);
	if (restartConflict) return c.json(restartConflict, 409);
	const admissionConflict = workflowControlAdmissionConflict(run);
	if (admissionConflict) return c.json(admissionConflict, 409);
	if (!run.instanceId) return c.json({ error: "no_instance" }, 409);
	try {
		const handle = await c.env.WORKFLOWS.get(run.instanceId);
		const before = await readEngineStatus(handle);
		if (["paused", "waitingForPause"].includes(before.status)) {
			await updateSkillRunAfterControl(skillRuntimeDb(), run.runId, "paused", {
				expectedExecutionEpoch: run.executionEpoch,
			});
			return c.json({
				ok: true,
				runId: run.runId,
				workflowInstanceId: run.instanceId,
				executionEpoch: run.executionEpoch,
				action: "pause",
				status: "paused",
				engineStatus: before.status,
				engine: before,
				deduplicated: true,
			});
		}
		if (["complete", "errored", "terminated"].includes(before.status)) {
			return c.json(
				{
					error: "workflow_not_controllable",
					action: "pause",
					engineStatus: before.status,
				},
				409,
			);
		}
		const confirmed = await invokeControlWithConfirmation({
			handle,
			action: () => handle.pause(),
			accept: (status) => status === "paused" || status === "waitingForPause",
		});
		const status = mapWorkflowEngineStatus(confirmed.engine.status);
		if (!status) {
			throw new Error("workflow engine returned an unrecognized status");
		}
		await updateSkillRunAfterControl(skillRuntimeDb(), run.runId, status, {
			expectedExecutionEpoch: run.executionEpoch,
		});
		logRunEvent("run.paused", {
			runId: run.runId,
			workflowInstanceId: run.instanceId,
			previousStatus: run.status,
			status,
		});
		return c.json({
			ok: true,
			runId: run.runId,
			workflowInstanceId: run.instanceId,
			executionEpoch: run.executionEpoch,
			action: "pause",
			status,
			engineStatus: confirmed.engine.status,
			engine: confirmed.engine,
			deduplicated: false,
			operationAttempts: confirmed.operationAttempts,
			statusChecks: confirmed.statusChecks,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logControlFailure("pause", error, run.runId);
		return c.json({ error: "workflow_pause_failed", message }, 502);
	}
}

/** Resume an instance that was explicitly paused. */
export async function resumeRun(c: Context<AppEnv>) {
	const parsed = ControlRequestSchema.safeParse(
		await c.req.json().catch(() => ({})),
	);
	if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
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
	const retiredConflict = workflowControlRetiredConflict(run);
	if (retiredConflict) return c.json(retiredConflict, 409);
	const restartConflict = workflowControlRestartConflict(run);
	if (restartConflict) return c.json(restartConflict, 409);
	const admissionConflict = workflowControlAdmissionConflict(run);
	if (admissionConflict) return c.json(admissionConflict, 409);
	if (!run.instanceId) return c.json({ error: "no_instance" }, 409);
	try {
		const handle = await c.env.WORKFLOWS.get(run.instanceId);
		const before = await readEngineStatus(handle);
		if (before.status === "running" || before.status === "queued") {
			const status = mapWorkflowEngineStatus(before.status);
			if (!status) {
				throw new Error("workflow engine returned an unrecognized status");
			}
			await updateSkillRunAfterControl(skillRuntimeDb(), run.runId, status, {
				expectedExecutionEpoch: run.executionEpoch,
			});
			return c.json({
				ok: true,
				runId: run.runId,
				workflowInstanceId: run.instanceId,
				executionEpoch: run.executionEpoch,
				action: "resume",
				status,
				engineStatus: before.status,
				engine: before,
				deduplicated: true,
			});
		}
		if (before.status === "waiting") {
			return c.json(
				{
					error: "workflow_hibernating",
					action: "resume",
					engineStatus: before.status,
					message:
						"the instance is sleeping, between retries, or waiting for an event; wait for its timer or send the matching event when applicable",
				},
				409,
			);
		}
		if (["complete", "errored", "terminated"].includes(before.status)) {
			return c.json(
				{
					error: "workflow_not_controllable",
					action: "resume",
					engineStatus: before.status,
				},
				409,
			);
		}
		const confirmed = await invokeControlWithConfirmation({
			handle,
			action: () => handle.resume(),
			accept: (status) =>
				["queued", "running", "waiting", "complete", "errored"].includes(
					status,
				),
		});
		const status = mapWorkflowEngineStatus(confirmed.engine.status);
		if (!status) {
			throw new Error("workflow engine returned an unrecognized status");
		}
		if (["completed", "failed", "canceled"].includes(status)) {
			const engineError = workflowEngineErrorText(confirmed.engine.error);
			const submissionSettled = await settleWorkflowSubmissionBeforeTerminal({
				db: skillRuntimeDb(),
				runId: run.runId,
				organizationId: run.orgId,
				executionEpoch: run.executionEpoch,
				status,
				error: engineError,
			});
			if (!submissionSettled) {
				return c.json({ error: "workflow_submission_settlement_pending" }, 503);
			}
			await reconcileSkillRun(skillRuntimeDb(), run.runId, {
				status,
				result: status === "completed" ? confirmed.engine.output : undefined,
				error: status === "failed" ? engineError : null,
				expectedExecutionEpoch: run.executionEpoch,
			});
		} else {
			await updateSkillRunAfterControl(skillRuntimeDb(), run.runId, status, {
				expectedExecutionEpoch: run.executionEpoch,
			});
		}
		logRunEvent("run.resumed", {
			runId: run.runId,
			workflowInstanceId: run.instanceId,
			previousStatus: run.status,
			status,
		});
		return c.json({
			ok: true,
			runId: run.runId,
			workflowInstanceId: run.instanceId,
			executionEpoch: run.executionEpoch,
			action: "resume",
			status,
			engineStatus: confirmed.engine.status,
			engine: confirmed.engine,
			deduplicated: false,
			operationAttempts: confirmed.operationAttempts,
			statusChecks: confirmed.statusChecks,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logControlFailure("resume", error, run.runId);
		return c.json({ error: "workflow_resume_failed", message }, 502);
	}
}

/** Terminate a workflow, optionally running registered rollback handlers. */
export async function cancelRun(c: Context<AppEnv>) {
	const parsed = CancelRequestSchema.safeParse(
		await c.req.json().catch(() => ({})),
	);
	if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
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
	const retiredConflict = workflowControlRetiredConflict(run);
	if (retiredConflict) return c.json(retiredConflict, 409);
	const restartConflict = workflowControlRestartConflict(run);
	if (restartConflict) return c.json(restartConflict, 409);
	const admissionConflict = workflowControlAdmissionConflict(run);
	if (admissionConflict) return c.json(admissionConflict, 409);
	if (!run.instanceId) return c.json({ error: "no_instance" }, 409);
	try {
		const handle = await c.env.WORKFLOWS.get(run.instanceId);
		const before = await readEngineStatus(handle);
		if (before.status === "terminated") {
			const submissionSettled = await settleWorkflowSubmissionBeforeTerminal({
				db: skillRuntimeDb(),
				runId: run.runId,
				organizationId: run.orgId,
				executionEpoch: run.executionEpoch,
				status: "canceled",
			});
			if (!submissionSettled) {
				return c.json({ error: "workflow_submission_settlement_pending" }, 503);
			}
			await updateSkillRunAfterControl(
				skillRuntimeDb(),
				run.runId,
				"canceled",
				{
					clearRestartIntent: true,
					expectedExecutionEpoch: run.executionEpoch,
				},
			);
			return c.json({
				ok: true,
				runId: run.runId,
				workflowInstanceId: run.instanceId,
				executionEpoch: run.executionEpoch,
				action: "cancel",
				rollback: parsed.data.rollback,
				status: "canceled",
				engineStatus: before.status,
				engine: before,
				deduplicated: true,
			});
		}
		if (before.status === "complete" || before.status === "errored") {
			return c.json(
				{
					error: "workflow_not_controllable",
					action: "cancel",
					engineStatus: before.status,
				},
				409,
			);
		}
		const confirmed = await invokeControlWithConfirmation({
			handle,
			action: () => handle.terminate({ rollback: parsed.data.rollback }),
			accept: (status) => status === "terminated",
		});
		const submissionSettled = await settleWorkflowSubmissionBeforeTerminal({
			db: skillRuntimeDb(),
			runId: run.runId,
			organizationId: run.orgId,
			executionEpoch: run.executionEpoch,
			status: "canceled",
		});
		if (!submissionSettled) {
			return c.json({ error: "workflow_submission_settlement_pending" }, 503);
		}
		await updateSkillRunAfterControl(skillRuntimeDb(), run.runId, "canceled", {
			clearRestartIntent: true,
			expectedExecutionEpoch: run.executionEpoch,
		});
		logRunEvent("run.canceled", {
			runId: run.runId,
			workflowInstanceId: run.instanceId,
			previousStatus: run.status,
			status: "canceled",
		});
		return c.json({
			ok: true,
			runId: run.runId,
			workflowInstanceId: run.instanceId,
			executionEpoch: run.executionEpoch,
			action: "cancel",
			rollback: parsed.data.rollback,
			status: "canceled",
			engineStatus: confirmed.engine.status,
			engine: confirmed.engine,
			deduplicated: false,
			operationAttempts: confirmed.operationAttempts,
			statusChecks: confirmed.statusChecks,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logControlFailure("cancel", error, run.runId);
		return c.json({ error: "workflow_cancel_failed", message }, 502);
	}
}
