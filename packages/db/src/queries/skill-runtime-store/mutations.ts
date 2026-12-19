import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { likeText } from "../../core-store/dialect";
import { skillRuns } from "../../schema/cognitive";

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
	const t = coreTable(db, skillRuns);
	const now = new Date().toISOString();
	const terminal = ["completed", "failed", "canceled"].includes(status);
	const rows = await db
		.update(t)
		.set({
			status: status as typeof t.$inferSelect.status,
			startedAt:
				options.restart && options.requireRestartIntent
					? sql`coalesce(restart_requested_at, started_at)`
					: t.startedAt,
			result: options.restart ? null : t.result,
			error: options.restart ? null : t.error,
			costSummary: options.restart ? null : t.costSummary,
			lastReconciledAt: options.restart ? null : t.lastReconciledAt,
			completedAt: options.restart
				? null
				: terminal
					? sql`coalesce(completed_at, ${now})`
					: t.completedAt,
			pausedAt: status === "paused" ? sql`coalesce(paused_at, ${now})` : null,
			restartRequestedAt: options.clearRestartIntent
				? null
				: t.restartRequestedAt,
			restartCommandId: options.clearRestartIntent ? null : t.restartCommandId,
		})
		.where(sql`id = ${runId}
			    AND (CAST(${options.expectedExecutionEpoch ?? null} AS double precision) IS NULL OR execution_epoch = ${options.expectedExecutionEpoch ?? null})
			    AND (${options.requireRestartIntent ? 1 : 0} = 0 OR restart_requested_at IS NOT NULL)
			    AND (
			      ${options.requireAdmissionMarker ? 1 : 0} = 0 OR (
			        status = 'failed' AND (
			          ${likeText(db, sql`error`, "WORKFLOW_ADMISSION_PENDING:%")}
			          OR ${likeText(db, sql`error`, "WORKFLOW_ADMISSION_CREATE_FAILED:%")}
			        )
			      )
			    )
			    AND (
			      status NOT IN ('completed','failed','canceled')
			      OR (${options.restart ? 1 : 0} = 1 AND ${options.requireRestartIntent ? 1 : 0} = 1 AND restart_requested_at IS NOT NULL)
			      OR (${options.restart ? 1 : 0} = 1 AND ${options.requireAdmissionMarker ? 1 : 0} = 1 AND status = 'failed' AND (
			        ${likeText(db, sql`error`, "WORKFLOW_ADMISSION_PENDING:%")}
			        OR ${likeText(db, sql`error`, "WORKFLOW_ADMISSION_CREATE_FAILED:%")}
			      ))
			    )`)
		.returning({ id: t.id });
	return rows.length === 1;
}

export async function touchSkillRunReconciled(
	db: DbClient,
	runId: string,
	executionEpoch: number,
): Promise<void> {
	const t = coreTable(db, skillRuns);
	await db
		.update(t)
		.set({ lastReconciledAt: new Date().toISOString() })
		.where(and(eq(t.id, runId), eq(t.executionEpoch, executionEpoch)));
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
	const t = coreTable(db, skillRuns);
	const isTerminal = ["completed", "failed", "canceled"].includes(patch.status);
	const isPaused = patch.status === "paused";
	const [row] = await db
		.update(t)
		.set({
			status: patch.status as typeof t.$inferSelect.status,
			result: sql`coalesce(${patch.result === undefined ? null : JSON.stringify(patch.result)}, result)`,
			error: sql`coalesce(${patch.error ?? null}, error)`,
			completedAt: isTerminal
				? sql`coalesce(completed_at, ${now})`
				: t.completedAt,
			pausedAt: isPaused ? sql`coalesce(paused_at, ${now})` : t.pausedAt,
		})
		.where(sql`id = ${runId}
			   AND (CAST(${patch.expectedExecutionEpoch ?? null} AS double precision) IS NULL OR execution_epoch = ${patch.expectedExecutionEpoch ?? null})
			   AND (
			     status NOT IN ('completed','failed','canceled')
			     OR (
			       status = 'failed'
			       AND ${patch.status} = 'failed'
			       AND (${likeText(db, sql`error`, "WORKFLOW_ADMISSION_PENDING:%")}
			            OR ${likeText(db, sql`error`, "WORKFLOW_ADMISSION_CREATE_FAILED:%")})
			     )
			   )`)
		.returning({
			execution_epoch: t.executionEpoch,
			restart_requested_at: t.restartRequestedAt,
		});
	return row ?? null;
}
