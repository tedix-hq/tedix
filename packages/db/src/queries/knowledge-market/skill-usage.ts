import { and, eq, gte, isNotNull, ne, sql } from "drizzle-orm";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { skillEntries, skillUsageEvents } from "../../schema/cognitive";

/** Cap on (user, owner) flow groups read per report. */
export const KNOWLEDGE_MARKET_FLOW_GROUP_CAP = 500;
const SKILL_REPUTE_GROUP_CAP = 200;

/** One (consumer, owner) execution-flow group from skill_usage_events. */
export interface SkillFlowRow {
	/** Executing tedi; null = direct human/org-level usage report. */
	userTediId: string | null;
	/** Owning tedi of the executed skill; null = commons (org-scoped skill). */
	ownerTediId: string | null;
	executions: number;
	distinctSkills: number;
}

/** Per-owner cross-use aggregate (consumer ≠ owner, both non-null). */
export interface SkillReputeRow {
	ownerTediId: string;
	/** Distinct owned skills executed by at least one other tedi. */
	skillsUsedByOthers: number;
	executionsByOthers: number;
	distinctConsumers: number;
}

function skillUsageInWindow(db: DbQueryClient, orgId: string, since: string) {
	const alias =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)
			: sqliteAlias;
	const usage = alias(coreTable(db, skillUsageEvents), "usage");
	const skills = alias(coreTable(db, skillEntries), "skills");
	const windowedUsage = and(
		eq(usage.organizationId, orgId),
		gte(usage.createdAt, since),
	);
	return { usage, skills, windowedUsage };
}

export async function readSkillFlows(
	db: DbQueryClient,
	orgId: string,
	since: string,
): Promise<SkillFlowRow[]> {
	const { usage, skills, windowedUsage } = skillUsageInWindow(db, orgId, since);
	return db
		.select({
			userTediId: sql<string | null>`${usage.tediId}`.as("userTediId"),
			ownerTediId: sql<string | null>`${skills.tediId}`.as("ownerTediId"),
			executions: sql<number>`count(*)`.as("executions"),
			distinctSkills: sql<number>`count(DISTINCT ${usage.skillId})`.as(
				"distinctSkills",
			),
		})
		.from(usage)
		.innerJoin(skills, eq(skills.id, usage.skillId))
		.where(windowedUsage)
		.groupBy(usage.tediId, skills.tediId)
		.limit(KNOWLEDGE_MARKET_FLOW_GROUP_CAP);
}

export async function readSkillRepute(
	db: DbQueryClient,
	orgId: string,
	since: string,
): Promise<SkillReputeRow[]> {
	const { usage, skills, windowedUsage } = skillUsageInWindow(db, orgId, since);
	return db
		.select({
			ownerTediId: sql<string>`${skills.tediId}`.as("ownerTediId"),
			skillsUsedByOthers: sql<number>`count(DISTINCT ${usage.skillId})`.as(
				"skillsUsedByOthers",
			),
			executionsByOthers: sql<number>`count(*)`.as("executionsByOthers"),
			distinctConsumers: sql<number>`count(DISTINCT ${usage.tediId})`.as(
				"distinctConsumers",
			),
		})
		.from(usage)
		.innerJoin(skills, eq(skills.id, usage.skillId))
		.where(
			and(
				windowedUsage,
				isNotNull(usage.tediId),
				isNotNull(skills.tediId),
				ne(usage.tediId, skills.tediId),
			),
		)
		.groupBy(skills.tediId)
		.limit(SKILL_REPUTE_GROUP_CAP);
}
