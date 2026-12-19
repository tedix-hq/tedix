import { eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { skillRuns } from "../../schema/cognitive";

export async function loadSkillRunSnapshotRow(db: DbClient, runId: string) {
	const t = coreTable(db, skillRuns);
	const [row] = await db
		.select({
			skill_id: t.skillId,
			tedi_id: t.tediId,
			organization_id: t.organizationId,
			params: sql<string | null>`cast(${t.params} as text)`,
			execution_epoch: t.executionEpoch,
			runtime_environment: t.runtimeEnvironment,
			workflow_retired_at: t.workflowRetiredAt,
			error: t.error,
			started_at: t.startedAt,
			skill_slug: t.skillSlug,
			skill_revision: t.skillRevision,
			workflow_source: t.workflowSource,
			skill_doc: t.skillDoc,
			capability_manifest: sql<
				string | null
			>`cast(${t.capabilityManifest} as text)`,
			resource_access_envelope: sql<
				string | null
			>`cast(${t.resourceAccessEnvelope} as text)`,
			certification: t.certification,
			created_by: t.createdBy,
			work_item_id: t.workItemId,
			origin_tedi_run_id: t.originTediRunId,
		})
		.from(t)
		.where(eq(t.id, runId))
		.limit(1);
	return row ?? null;
}

export async function getSkillRunRow(db: DbClient, runId: string) {
	const t = coreTable(db, skillRuns);
	const [row] = await db
		.select({
			id: t.id,
			skill_id: t.skillId,
			tedi_id: t.tediId,
			organization_id: t.organizationId,
			workflow_instance_id: t.workflowInstanceId,
			execution_epoch: t.executionEpoch,
			restart_requested_at: t.restartRequestedAt,
			restart_command_id: t.restartCommandId,
			workflow_retired_at: t.workflowRetiredAt,
			runtime_environment: t.runtimeEnvironment,
			status: t.status,
			error: t.error,
			started_at: t.startedAt,
			completed_at: t.completedAt,
			paused_at: t.pausedAt,
		})
		.from(t)
		.where(eq(t.id, runId))
		.limit(1);
	return row ?? null;
}
