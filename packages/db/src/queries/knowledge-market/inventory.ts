import { and, eq, exists, gte, isNotNull, isNull, sql } from "drizzle-orm";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { skillEntries, skillUsageEvents } from "../../schema/cognitive";

const SKILL_OWNERSHIP_GROUP_CAP = 200;

export interface CommonsInventoryRow {
	totalCommonsSkills: number;
	/** NULL when the org has zero commons skills (D1 sum() over an empty set). */
	usedCommonsSkills: number | null;
}

export interface SkillOwnershipRow {
	tediId: string;
	ownedSkills: number;
}

function skillInventory(db: DbQueryClient) {
	const alias =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)
			: sqliteAlias;
	const skills = alias(coreTable(db, skillEntries), "skills");
	const unarchivedSkill = sql`coalesce(${skills.lifecycleState}, 'draft') <> 'archived'`;
	return { alias, skills, unarchivedSkill };
}

export async function readCommonsInventory(
	db: DbQueryClient,
	orgId: string,
	since: string,
): Promise<CommonsInventoryRow> {
	const { alias, skills, unarchivedSkill } = skillInventory(db);
	const usage = alias(coreTable(db, skillUsageEvents), "usage");
	const windowedUsage = and(
		eq(usage.organizationId, orgId),
		gte(usage.createdAt, since),
	);
	const [commons] = await db
		.select({
			totalCommonsSkills: sql<number>`count(*)`.as("totalCommonsSkills"),
			usedCommonsSkills: sql<number | null>`sum(CASE WHEN ${exists(
				db
					.select({ one: sql`1` })
					.from(usage)
					.where(and(eq(usage.skillId, skills.id), windowedUsage)),
			)} THEN 1 ELSE 0 END)`.as("usedCommonsSkills"),
		})
		.from(skills)
		.where(
			and(
				eq(skills.organizationId, orgId),
				isNull(skills.tediId),
				isNull(skills.appId),
				unarchivedSkill,
			),
		);
	return commons ?? { totalCommonsSkills: 0, usedCommonsSkills: 0 };
}

export async function readSkillOwnership(
	db: DbQueryClient,
	orgId: string,
): Promise<SkillOwnershipRow[]> {
	const { skills, unarchivedSkill } = skillInventory(db);
	return db
		.select({
			tediId: sql<string>`${skills.tediId}`.as("tediId"),
			ownedSkills: sql<number>`count(*)`.as("ownedSkills"),
		})
		.from(skills)
		.where(
			and(
				eq(skills.organizationId, orgId),
				isNotNull(skills.tediId),
				unarchivedSkill,
			),
		)
		.groupBy(skills.tediId)
		.limit(SKILL_OWNERSHIP_GROUP_CAP);
}
