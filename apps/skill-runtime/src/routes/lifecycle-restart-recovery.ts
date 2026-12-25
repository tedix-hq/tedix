import { skillRuntimeDb } from "../db";
import type { Context } from "hono";
import type * as z from "zod";
import { readEngineStatus, type RunStatus } from "../control-admission";
import { logControlFailure } from "../control-log";
import type { AppEnv, RestartRequestSchema } from "../control-requests";
import { finalizeAbortedSkillRunRestart, getSkillRun } from "../db-runs";
import { type SkillRunRow } from "../db-run-rows";
import { hasWorkflowExecutionEpochStarted } from "../workflow-execution-epoch";
import {
	abortAmbiguousWorkflowRestart,
	retireUnstartedWorkflowRestart,
} from "../workflow-restart";
import { settleAbortedWorkflowRestartSubmission } from "../workflow-submission";

type RestartRequest = z.output<typeof RestartRequestSchema>;

export async function retireUnstartedRestart(
	c: Context<AppEnv>,
	request: RestartRequest,
	run: SkillRunRow,
	instanceId: string,
) {
	if (request.abortUnknown || !request.reason?.trim())
		return c.json(
			{
				error: "workflow_restart_retirement_invalid",
				message:
					"Retire the old run only: supply an audit reason and do not combine recovery modes.",
			},
			400,
		);
	const engine = run.workflowRetiredAt
		? null
		: await readEngineStatus(await c.env.WORKFLOWS.get(instanceId));
	const retirement = await retireUnstartedWorkflowRestart({
		db: skillRuntimeDb(),
		runId: run.runId,
		organizationId: run.orgId,
		runtimeEnvironment: run.runtimeEnvironment,
		restartId: request.restartId,
		executionEpoch: run.executionEpoch,
		from: request.from,
		reason: request.reason,
		engine: engine
			? { status: engine.status, observedAt: new Date().toISOString() }
			: null,
	});
	try {
		const settled = await settleAbortedWorkflowRestartSubmission({
			db: skillRuntimeDb(),
			runId: run.runId,
			organizationId: run.orgId,
			restartId: request.restartId,
			executionEpoch: run.executionEpoch,
		});
		if (!settled)
			return c.json(
				{
					error: "workflow_restart_retirement_projection_pending",
					retired: true,
					message:
						"The old workflow is permanently retired. Its cancellation record is still pending; repeat only this exact retirement command.",
				},
				503,
			);
		await finalizeAbortedSkillRunRestart(
			skillRuntimeDb(),
			run.runId,
			run.executionEpoch,
			request.restartId,
		);
		const current = await getSkillRun(
			skillRuntimeDb(),
			run.runId,
			run.runtimeEnvironment,
		);
		if (
			!current ||
			current.executionEpoch !== run.executionEpoch ||
			current.status !== "canceled" ||
			!current.workflowRetiredAt ||
			current.restartRequestedAt ||
			current.restartCommandId
		)
			return c.json(
				{
					error: "workflow_restart_retirement_projection_pending",
					retired: true,
				},
				503,
			);
		return c.json({
			ok: true,
			runId: run.runId,
			workflowInstanceId: instanceId,
			executionEpoch: run.executionEpoch,
			action: "restart_retire",
			restartId: request.restartId,
			status: "canceled" as RunStatus,
			restartRetired: true,
			engine,
			deduplicated: retirement.deduplicated,
			operationAttempts: 0,
			statusChecks: engine ? 1 : 0,
		});
	} catch (error) {
		logControlFailure("restart_retirement_projection", error, run.runId);
		return c.json(
			{
				error: "workflow_restart_retirement_projection_pending",
				retired: true,
				message:
					"The old workflow is permanently retired. Its cancellation record is not confirmed; repeat only this exact retirement command.",
			},
			503,
		);
	}
}

export async function abortUnknownRestart(
	c: Context<AppEnv>,
	request: RestartRequest,
	run: SkillRunRow,
	instanceId: string,
) {
	if (!request.reason) {
		return c.json(
			{
				error: "workflow_restart_abort_reason_required",
				message: "operator abort requires an audit reason",
			},
			400,
		);
	}
	if (!run.restartRequestedAt || run.restartCommandId !== request.restartId) {
		const replay = await abortAmbiguousWorkflowRestart({
			db: skillRuntimeDb(),
			runId: run.runId,
			restartId: request.restartId,
			executionEpoch: run.executionEpoch,
			from: request.from,
			reason: request.reason,
			dedupeOnly: true,
		});
		return c.json({
			ok: true,
			runId: run.runId,
			workflowInstanceId: instanceId,
			action: "restart_abort",
			restartId: request.restartId,
			from: request.from ?? null,
			executionEpoch: run.executionEpoch,
			status: run.status as RunStatus,
			engine: null,
			restartAborted: true,
			deduplicated: replay.deduplicated,
			operationAttempts: 0,
			statusChecks: 0,
		});
	}
	if (
		await hasWorkflowExecutionEpochStarted(
			skillRuntimeDb(),
			run.runId,
			run.executionEpoch,
		)
	) {
		return c.json(
			{
				error: "workflow_restart_abort_epoch_started",
				message: "the reserved epoch has start evidence and cannot be aborted",
			},
			409,
		);
	}
	const handle = await c.env.WORKFLOWS.get(instanceId);
	const engine = await readEngineStatus(handle);
	if (engine.status !== "complete" && engine.status !== "errored") {
		return c.json(
			{
				error: "workflow_restart_abort_engine_not_terminal",
				message:
					"operator abort requires the engine to remain on its prior terminal state",
				engineStatus: engine.status,
			},
			409,
		);
	}
	const aborted = await abortAmbiguousWorkflowRestart({
		db: skillRuntimeDb(),
		runId: run.runId,
		restartId: request.restartId,
		executionEpoch: run.executionEpoch,
		from: request.from,
		reason: request.reason,
	});
	const submissionAborted = await settleAbortedWorkflowRestartSubmission({
		db: skillRuntimeDb(),
		runId: run.runId,
		organizationId: run.orgId,
		restartId: request.restartId,
		executionEpoch: run.executionEpoch,
	});
	if (!submissionAborted) {
		return c.json(
			{
				error: "workflow_restart_abort_submission_pending",
				message:
					"operator abort was recorded but the reserved submission epoch could not yet be canceled; retry the exact command",
				restartId: request.restartId,
				executionEpoch: run.executionEpoch,
			},
			503,
		);
	}
	await finalizeAbortedSkillRunRestart(
		skillRuntimeDb(),
		run.runId,
		run.executionEpoch,
		request.restartId,
	);
	const current = await getSkillRun(skillRuntimeDb(), run.runId);
	const projectionReady = Boolean(
		current &&
		current.executionEpoch === run.executionEpoch &&
		current.status === "canceled" &&
		current.restartRequestedAt == null &&
		current.restartCommandId == null,
	);
	if (!projectionReady) {
		return c.json(
			{
				error: "workflow_restart_abort_projection_pending",
				message:
					"the reserved submission epoch was canceled but the run projection is not finalized; retry the exact command",
				restartId: request.restartId,
				executionEpoch: run.executionEpoch,
			},
			503,
		);
	}
	return c.json({
		ok: true,
		runId: run.runId,
		workflowInstanceId: instanceId,
		action: "restart_abort",
		restartId: request.restartId,
		from: request.from ?? null,
		executionEpoch: run.executionEpoch,
		status: "canceled" as RunStatus,
		engine,
		restartAborted: true,
		deduplicated: aborted.deduplicated,
		operationAttempts: 0,
		statusChecks: 1,
	});
}
