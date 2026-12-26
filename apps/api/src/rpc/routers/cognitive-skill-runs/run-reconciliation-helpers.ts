import { setSkillRunCostSummary } from "@tedix/db/queries/skill-runs/lifecycle";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import type { SkillRun } from "@tedix/db/schema/cognitive";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { parseSkillWorkflowRecords } from "../../../services/skill-workflow-inspection";
import { computeSkillRunCostSummary } from "../../../services/skill-workflow-metrics";
import type { BaseContext } from "../../orpc";
import { resolveSkillRunArtifacts } from "./shared";

/**
 * Best-effort per-run cost/effort capture at the first terminal observation.
 * Rolls the run's durable step evidence into `skill_runs.cost_summary` the
 * first time a `completed`/`failed` run is reconciled with a null summary.
 * The DB write is guarded on `cost_summary IS NULL`, so concurrent observers
 * are idempotent and the first persisted rollup wins. Fail-soft by contract:
 * a compute or write failure must never block reconciliation.
 */
export async function captureSkillRunCostSummary(
	context: BaseContext,
	orgId: string,
	run: SkillRun,
): Promise<SkillRun> {
	if (run.workflowRetiredAt) {
		return run;
	}
	if (run.costSummary != null) return run;
	if (run.status !== "completed" && run.status !== "failed") return run;
	try {
		const { resolved, truncated } = await resolveSkillRunArtifacts(
			context,
			run.id,
			false,
			true, // operational step/timeline evidence only
		);
		if (truncated) {
			console.warn(
				`[skills.costSummary] run ${run.id} exceeds the bounded evidence scan; leaving cost_summary null instead of persisting a partial first-write rollup`,
			);
			return run;
		}
		const parsed = parseSkillWorkflowRecords(resolved, {
			includeContent: false,
		});
		const summary = computeSkillRunCostSummary({
			steps: parsed.steps,
			toolCalls: parsed.toolCalls,
			executionEpoch: run.executionEpoch ?? 0,
			startedAt: run.startedAt,
			completedAt: run.completedAt,
		});
		const persisted = await setSkillRunCostSummary(
			context.db,
			run.id,
			orgId,
			context.env.ENVIRONMENT,
			run.executionEpoch ?? 0,
			summary,
		);
		if (persisted) return { ...run, costSummary: summary };
		// Another observer won the first-write race — surface its rollup.
		const refreshed = await getSkillRun(
			context.db,
			run.id,
			orgId,
			context.env.ENVIRONMENT,
		);
		return (refreshed ?? run) as SkillRun;
	} catch (error) {
		console.warn(`[skills.costSummary] capture failed for ${run.id}`, {
			exception: safeExceptionTopology(error),
		});
		return run;
	}
}
