import { eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { skillRuns } from "../../schema-pg/tables/skills";

export async function loadSkillRunSnapshotRow(db: DbClient, runId: string) {
	const [row] = await db
		.select({
			skill_id: skillRuns.skillId,
			tedi_id: skillRuns.tediId,
			organization_id: skillRuns.organizationId,
			params: sql<string | null>`cast(${skillRuns.params} as text)`,
			execution_epoch: skillRuns.executionEpoch,
			runtime_environment: skillRuns.runtimeEnvironment,
			workflow_retired_at: skillRuns.workflowRetiredAt,
			error: skillRuns.error,
			started_at: skillRuns.startedAt,
			skill_slug: skillRuns.skillSlug,
			skill_revision: skillRuns.skillRevision,
			workflow_source: skillRuns.workflowSource,
			skill_doc: skillRuns.skillDoc,
			capability_manifest: sql<
				string | null
			>`cast(${skillRuns.capabilityManifest} as text)`,
			resource_access_envelope: sql<
				string | null
			>`cast(${skillRuns.resourceAccessEnvelope} as text)`,
			certification: skillRuns.certification,
			created_by: skillRuns.createdBy,
			work_item_id: skillRuns.workItemId,
			origin_tedi_run_id: skillRuns.originTediRunId,
		})
		.from(skillRuns)
		.where(eq(skillRuns.id, runId))
		.limit(1);
	return row ?? null;
}

export async function getSkillRunRow(db: DbClient, runId: string) {
	const [row] = await db
		.select({
			id: skillRuns.id,
			skill_id: skillRuns.skillId,
			tedi_id: skillRuns.tediId,
			organization_id: skillRuns.organizationId,
			workflow_instance_id: skillRuns.workflowInstanceId,
			execution_epoch: skillRuns.executionEpoch,
			restart_requested_at: skillRuns.restartRequestedAt,
			restart_command_id: skillRuns.restartCommandId,
			workflow_retired_at: skillRuns.workflowRetiredAt,
			runtime_environment: skillRuns.runtimeEnvironment,
			status: skillRuns.status,
			error: skillRuns.error,
			started_at: skillRuns.startedAt,
			completed_at: skillRuns.completedAt,
			paused_at: skillRuns.pausedAt,
			created_by: skillRuns.createdBy,
		})
		.from(skillRuns)
		.where(eq(skillRuns.id, runId))
		.limit(1);
	return row ?? null;
}
