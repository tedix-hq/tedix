import {
	createSkillRunFailedWorkItem,
	recordSkillRunEvent,
} from "@tedix/db/queries/skill-runs/terminal";
import type { PlatformDomainEnv } from "@tedix/worker-kit/platform-hosts";
import { logRuntimeFailure } from "./control-log";
import { getSkillRun, reconcileSkillRun } from "./db-runs";
import { isAdmissionCreateFailureMarker } from "./workflow-admission";
import { workflowEngineErrorText } from "./workflow-engine-error";
import { withWorkflowEvidenceRetry } from "./workflow-evidence";
import { recordWorkflowExecutionEpochOutcome } from "./workflow-execution-epoch";
import { settleWorkflowSubmissionBeforeTerminal } from "./workflow-submission";

export async function finishWorkflowExecution(
	input: Parameters<typeof recordWorkflowExecutionEpochOutcome>[0] & {
		env: PlatformDomainEnv;
		orgId: string;
		skillSlug: string | null;
	} & (
			| { outcome: "completed"; result: unknown }
			| { outcome: "failed"; error: unknown }
		),
) {
	const { db, runId, executionEpoch, orgId, outcome, env } = input;
	const observedAt = await recordWorkflowExecutionEpochOutcome(input);
	// A sealed success must never become a failure because history is unavailable.
	// The background reconciler can recover a missed write from the same evidence.
	try {
		await withWorkflowEvidenceRetry("epoch.history", async () => {
			const row = await getSkillRun(db, runId);
			if (
				!row ||
				row.orgId !== orgId ||
				row.executionEpoch !== executionEpoch ||
				row.workflowRetiredAt
			)
				return;
			if (isAdmissionCreateFailureMarker(row) || row.restartRequestedAt)
				throw new Error("Workflow admission or restart still pending");
			if (["completed", "failed", "canceled"].includes(row.status)) return;
			const error =
				outcome === "failed"
					? workflowEngineErrorText(
							input.error instanceof Error
								? { name: input.error.name, message: input.error.message }
								: String(input.error),
						)
					: null;
			if (
				!(await settleWorkflowSubmissionBeforeTerminal({
					db,
					runId,
					organizationId: orgId,
					executionEpoch,
					status: outcome,
					error,
				}))
			)
				throw new Error("Workflow submission could not settle");
			if (
				!(await reconcileSkillRun(db, runId, {
					status: outcome,
					result: outcome === "completed" ? input.result : undefined,
					error,
					expectedExecutionEpoch: executionEpoch,
					completedAt: observedAt,
				}))
			)
				return;
			const observation = {
				orgId,
				createdBy: row.createdBy,
				run: {
					id: runId,
					tediId: row.tediId,
					skillId: row.skillId,
					workflowInstanceId: row.instanceId,
					skillSlug: input.skillSlug,
				},
				epoch: executionEpoch,
				status: outcome,
				errorPreview: error?.slice(0, 500) ?? null,
				observedAt,
			};
			const effects = [recordSkillRunEvent(db, observation)];
			if (outcome === "failed")
				effects.push(createSkillRunFailedWorkItem({ db, env }, observation));
			for (const result of await Promise.allSettled(effects)) {
				if (result.status === "rejected")
					logRuntimeFailure(
						"workflow.reconciliation_row.failed",
						result.reason,
						runId,
					);
			}
		});
	} catch (error) {
		logRuntimeFailure("workflow.reconciliation_row.failed", error, runId);
	}
}
