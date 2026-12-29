import { and, desc, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	skillEntries,
	skillSavedVersions,
} from "../../schema-pg/tables/skills";

export function listSavedSkillVersions(
	db: DbQueryClient,
	organizationId: string,
	skillId: string,
	tediId?: string,
) {
	return db
		.select({
			revision: skillSavedVersions.revision,
			revisionReasoning: skillSavedVersions.revisionReasoning,
			savedAt: skillSavedVersions.savedAt,
			hasWorkflow:
				sql<boolean>`coalesce(${skillSavedVersions.files} ? 'scripts/workflow.ts', false)`.as(
					"has_workflow",
				),
		})
		.from(skillSavedVersions)
		.innerJoin(
			skillEntries,
			and(
				eq(skillEntries.id, skillSavedVersions.skillId),
				eq(skillEntries.organizationId, skillSavedVersions.organizationId),
			),
		)
		.where(
			and(
				eq(skillSavedVersions.skillId, skillId),
				eq(skillSavedVersions.organizationId, organizationId),
				tediId ? eq(skillEntries.tediId, tediId) : undefined,
			),
		)
		.orderBy(desc(skillSavedVersions.revision));
}

export async function getSavedSkillVersion(
	db: DbQueryClient,
	organizationId: string,
	skillId: string,
	revision: number,
) {
	const [version] = await db
		.select({
			content: skillSavedVersions.content,
			files: skillSavedVersions.files,
		})
		.from(skillSavedVersions)
		.where(
			and(
				eq(skillSavedVersions.skillId, skillId),
				eq(skillSavedVersions.organizationId, organizationId),
				eq(skillSavedVersions.revision, revision),
			),
		);
	return version ?? null;
}
