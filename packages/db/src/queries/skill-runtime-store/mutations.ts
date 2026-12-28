import { announceRunStatusChange } from "../../core-store/work-change";
import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { likeText } from "../../core-store/pg-sql";
import { skillRuns } from "../../schema-pg/tables/skills";

export async function updateSkillRunAfterControl(
	db: DbClient,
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
	const now = new Date().toISOString();
	const terminal = ["completed", "failed", "canceled"].includes(status);
	const rows = await db
		.update(skillRuns)
		.set({
			status: status as typeof skillRuns.$inferSelect.status,
			startedAt:
				options.restart && options.requireRestartIntent
					? sql`coalesce(restart_requested_at, started_at)`
					: skillRuns.startedAt,
			result: options.restart ? null : skillRuns.result,
			error: options.restart ? null : skillRuns.error,
			costSummary: options.restart ? null : skillRuns.costSummary,
			lastReconciledAt: options.restart ? null : skillRuns.lastReconciledAt,
			completedAt: options.restart
				? null
				: terminal
					? sql`coalesce(completed_at, ${now})`
					: skillRuns.completedAt,
			pausedAt: status === "paused" ? sql`coalesce(paused_at, ${now})` : null,
			restartRequestedAt: options.clearRestartIntent
				? null
				: skillRuns.restartRequestedAt,
			restartCommandId: options.clearRestartIntent
				? null
				: skillRuns.restartCommandId,
		})
		.where(sql`id = ${runId}
			    AND (CAST(${options.expectedExecutionEpoch ?? null} AS double precision) IS NULL OR execution_epoch = ${options.expectedExecutionEpoch ?? null})
			    AND (${options.requireRestartIntent ? 1 : 0} = 0 OR restart_requested_at IS NOT NULL)
			    AND (
			      ${options.requireAdmissionMarker ? 1 : 0} = 0 OR (
			        status = 'failed' AND (
			          ${likeText(sql`error`, "WORKFLOW_ADMISSION_PENDING:%")}
			          OR ${likeText(sql`error`, "WORKFLOW_ADMISSION_CREATE_FAILED:%")}
			        )
			      )
			    )
			    AND (
			      status NOT IN ('completed','failed','canceled')
			      OR (${options.restart ? 1 : 0} = 1 AND ${options.requireRestartIntent ? 1 : 0} = 1 AND restart_requested_at IS NOT NULL)
			      OR (${options.restart ? 1 : 0} = 1 AND ${options.requireAdmissionMarker ? 1 : 0} = 1 AND status = 'failed' AND (
			        ${likeText(sql`error`, "WORKFLOW_ADMISSION_PENDING:%")}
			        OR ${likeText(sql`error`, "WORKFLOW_ADMISSION_CREATE_FAILED:%")}
			      ))
			    )`)
		.returning({
			id: skillRuns.id,
			organizationId: skillRuns.organizationId,
		});
	announceRunStatusChange(rows[0]?.organizationId);
	return rows.length === 1;
}

export async function touchSkillRunReconciled(
	db: DbClient,
	runId: string,
	executionEpoch: number,
): Promise<void> {
	await db
		.update(skillRuns)
		.set({ lastReconciledAt: new Date().toISOString() })
		.where(
			and(
				eq(skillRuns.id, runId),
				eq(skillRuns.executionEpoch, executionEpoch),
			),
		);
}

export async function reconcileSkillRunRow(
	db: DbClient,
	runId: string,
	patch: {
		status: string;
		result?: unknown;
		error?: string | null;
		expectedExecutionEpoch?: number;
	},
	now: string,
) {
	const isTerminal = ["completed", "failed", "canceled"].includes(patch.status);
	const isPaused = patch.status === "paused";
	const [row] = await db
		.update(skillRuns)
		.set({
			status: patch.status as typeof skillRuns.$inferSelect.status,
			result: sql`coalesce(${patch.result === undefined ? null : JSON.stringify(patch.result)}, result)`,
			error: sql`coalesce(${patch.error ?? null}, error)`,
			completedAt: isTerminal
				? sql`coalesce(completed_at, ${now})`
				: skillRuns.completedAt,
			pausedAt: isPaused
				? sql`coalesce(paused_at, ${now})`
				: skillRuns.pausedAt,
		})
		.where(sql`id = ${runId}
			   AND (CAST(${patch.expectedExecutionEpoch ?? null} AS double precision) IS NULL OR execution_epoch = ${patch.expectedExecutionEpoch ?? null})
			   AND (
			     status NOT IN ('completed','failed','canceled')
			     OR (
			       status = 'failed'
			       AND ${patch.status} = 'failed'
			       AND (${likeText(sql`error`, "WORKFLOW_ADMISSION_PENDING:%")}
			            OR ${likeText(sql`error`, "WORKFLOW_ADMISSION_CREATE_FAILED:%")})
			     )
			   )`)
		.returning({
			execution_epoch: skillRuns.executionEpoch,
			restart_requested_at: skillRuns.restartRequestedAt,
			organization_id: skillRuns.organizationId,
		});
	if (!row) return null;
	const { organization_id, ...state } = row;
	announceRunStatusChange(organization_id);
	return state;
}
