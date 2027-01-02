import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	skillEntries,
	skillRuns,
	skillSchedules,
} from "../../schema-pg/tables/skills";
import {
	pinnedWorkflowSource,
	skillRunEnvironmentCondition,
} from "../skill-runs/shared";

/** Resolve only a timer's current, human-authored executable revision. */
export async function scheduledSkillSignInAuthor(
	db: DbQueryClient,
	input: {
		orgId: string;
		tediId: string;
		runId: string;
		executionEpoch: number;
		environment: Parameters<typeof skillRunEnvironmentCondition>[0];
	},
) {
	const [row] = await db
		.select({
			author: skillEntries.scheduleSignInAuthor,
			skillDoc: skillEntries.content,
		})
		.from(skillRuns)
		.innerJoin(
			skillEntries,
			and(
				eq(skillEntries.id, skillRuns.skillId),
				eq(skillEntries.organizationId, skillRuns.organizationId),
				eq(skillEntries.tediId, skillRuns.tediId),
				eq(skillEntries.revision, skillRuns.skillRevision),
				eq(skillEntries.content, skillRuns.skillDoc),
				sql`${skillEntries.files}->>'scripts/workflow.ts' = ${pinnedWorkflowSource}`,
			),
		)
		.innerJoin(
			skillSchedules,
			and(
				eq(skillSchedules.skillId, skillEntries.id),
				eq(skillSchedules.organizationId, skillRuns.organizationId),
				eq(skillSchedules.tediId, skillRuns.tediId),
				eq(skillSchedules.enabled, true),
				eq(skillSchedules.params, skillRuns.params),
				sql`${skillRuns.capabilityManifest}->'schedule'->>'cron' = ${skillSchedules.cron}`,
			),
		)
		.where(
			and(
				eq(skillRuns.id, input.runId),
				eq(skillRuns.organizationId, input.orgId),
				eq(skillRuns.tediId, input.tediId),
				eq(skillRuns.executionEpoch, input.executionEpoch),
				eq(skillRuns.createdBy, "schedule"),
				isNull(skillRuns.workflowRetiredAt),
				isNull(skillRuns.restartRequestedAt),
				inArray(skillRuns.status, ["queued", "running"]),
				inArray(skillEntries.lifecycleState, [
					"active",
					"proven",
					"crystallized",
				]),
				skillRunEnvironmentCondition(input.environment),
				sql`${skillEntries.scheduleSignInAuthor}->'revision' = to_jsonb(${skillEntries.revision})`,
			),
		)
		.limit(1);
	return row?.author?.tediId === input.tediId
		? { userId: row.author.userId, skillDoc: row.skillDoc }
		: undefined;
}
