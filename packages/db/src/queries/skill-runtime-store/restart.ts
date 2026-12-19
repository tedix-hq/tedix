import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import { skillRunArtifacts, skillRuns } from "../../schema/cognitive";

export async function reserveSkillRunExecutionEpoch(
	db: DbClient,
	runId: string,
	expectedExecutionEpoch: number,
	restartCommandId: string,
	previous?: {
		status: "completed" | "failed";
		startedAt: string | null;
		completedAt: string | null;
		error: string | null;
	},
): Promise<number | null> {
	const t = coreTable(db, skillRuns);
	const now = new Date().toISOString();
	const reserve = db
		.update(t)
		.set({
			executionEpoch: sql`execution_epoch + 1`,
			restartRequestedAt: now,
			restartCommandId,
		})
		.where(sql`id = ${runId}
			   AND execution_epoch = ${expectedExecutionEpoch}
			   AND restart_requested_at IS NULL
			   AND workflow_retired_at IS NULL
			   AND COALESCE(error, '') <> 'REVOKED'
			   AND substr(COALESCE(error, ''), 1, 8) <> 'REVOKED:'`)
		.returning({ execution_epoch: t.executionEpoch });
	if (!previous) return (await reserve)[0]?.execution_epoch ?? null;

	const artifacts = coreTable(db, skillRunArtifacts);
	const content = JSON.stringify(previous);
	const size = new TextEncoder().encode(content).byteLength;
	const archive = db
		.insert(artifacts)
		.select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("artifact_id"),
					runId: t.id,
					path: sql<string>`${`epochs/${expectedExecutionEpoch}/history.json`}`.as(
						"artifact_path",
					),
					mimeType: sql<string>`'application/json'`.as("artifact_mime"),
					sizeBytes:
						coreStore(db) === "postgres"
							? sql<number>`${size}::bigint`.as("artifact_size")
							: sql<number>`${size}`.as("artifact_size"),
					contentInline: sql<string>`${content}`.as("artifact_content"),
					attempt: sql<number>`1`.as("artifact_attempt"),
					outcome: sql<"success">`'success'`.as("artifact_outcome"),
					createdAt: sql<string>`${now}`.as("artifact_created"),
				})
				.from(t)
				.where(
					and(
						eq(t.id, runId),
						eq(t.executionEpoch, expectedExecutionEpoch + 1),
						eq(t.restartCommandId, restartCommandId),
						eq(t.restartRequestedAt, now),
					),
				),
		)
		.onConflictDoNothing({ target: [artifacts.runId, artifacts.path] });
	// The engine can replace its terminal result as soon as the restart is sent.
	const [[row]] = await db.batch([reserve, archive]);
	return row?.execution_epoch ?? null;
}

export async function clearSkillRunRestartIntent(
	db: DbClient,
	runId: string,
	executionEpoch: number,
): Promise<boolean> {
	const t = coreTable(db, skillRuns);
	const rows = await db
		.update(t)
		.set({ restartRequestedAt: null, restartCommandId: null })
		.where(sql`id = ${runId}
			    AND execution_epoch = ${executionEpoch}
			    AND restart_requested_at IS NOT NULL`)
		.returning({ id: t.id });
	return rows.length === 1;
}

export async function finalizeAbortedSkillRunRestart(
	db: DbClient,
	runId: string,
	executionEpoch: number,
	restartCommandId: string,
): Promise<boolean> {
	const t = coreTable(db, skillRuns);
	const now = new Date().toISOString();
	const rows = await db
		.update(t)
		.set({
			status: "canceled",
			result: null,
			error: null,
			costSummary: null,
			startedAt: t.restartRequestedAt,
			completedAt: now,
			pausedAt: null,
			workflowRetiredAt: sql`coalesce(workflow_retired_at, ${now})`,
			restartRequestedAt: null,
			restartCommandId: null,
		})
		.where(sql`id = ${runId}
			    AND execution_epoch = ${executionEpoch}
			    AND restart_requested_at IS NOT NULL
			    AND restart_command_id = ${restartCommandId}`)
		.returning({ id: t.id });
	return rows.length === 1;
}
