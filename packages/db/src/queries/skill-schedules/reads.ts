import { and, asc, eq, getColumns, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { skillEntries, skillSchedules } from "../../schema-pg/tables/skills";
import { tedis } from "../../schema-pg/tables/tedis";
import { workItems } from "../../schema-pg/tables/work";
import type { SkillEntry, SkillSchedule } from "../../schema/cognitive";

export async function getSkillSchedule(
	db: DbClient,
	skillId: string,
	organizationId?: string,
): Promise<SkillSchedule | undefined> {
	const [row] = await db
		.select()
		.from(skillSchedules)
		.where(
			and(
				eq(skillSchedules.skillId, skillId),
				organizationId
					? eq(skillSchedules.organizationId, organizationId)
					: undefined,
			),
		)
		.limit(1);
	return row;
}

/**
 * Schedules whose params name the private review project — or a Work Item in
 * it — trip the collection-read review guard; leave them out for callers
 * without access so one private schedule cannot refuse the whole list.
 */
function paramsReferenceExclusion(referenceId: string) {
	const params = sql`coalesce(${skillSchedules.params}::text, '')`;
	return [
		sql`strpos(${params}, ${referenceId}) = 0`,
		sql`NOT EXISTS (
			SELECT 1 FROM ${workItems}
			WHERE ${workItems.orgId} = ${skillSchedules.organizationId}
				AND ${workItems.projectId} = ${referenceId}
				AND strpos(${params}, ${workItems.id}) > 0
		)`,
	];
}

/** The manifest, only when it holds local slots; other content stays unread. */
const linkedSkillContent = sql<string | null>`(
	select case when ${skillEntries.content} like '%runsAt%' then ${skillEntries.content} end from ${skillEntries}
	where ${skillEntries.id} = ${skillSchedules.skillId}
	and ${skillEntries.organizationId} = ${skillSchedules.organizationId}
)`.as("linked_skill_content");

export async function listSkillSchedules(
	db: DbClient,
	organizationId: string,
	options: {
		skillId?: string;
		tediId?: string;
		enabled?: boolean;
		limit?: number;
		/** Leave out schedules whose params reference this id (a private project or its Work). */
		excludeParamsReferenceId?: string;
	},
): Promise<(SkillSchedule & { skillContent: string | null })[]> {
	const conditions = [
		eq(skillSchedules.organizationId, organizationId),
		sql`not exists (select 1 from ${skillEntries} where ${skillEntries.id} = ${skillSchedules.skillId} and ${skillEntries.organizationId} = ${skillSchedules.organizationId} and ${skillEntries.lifecycleState} = 'archived')`,
	];
	if (options.excludeParamsReferenceId) {
		conditions.push(
			...paramsReferenceExclusion(options.excludeParamsReferenceId),
		);
	}
	if (options.skillId)
		conditions.push(eq(skillSchedules.skillId, options.skillId));
	if (options.tediId)
		conditions.push(eq(skillSchedules.tediId, options.tediId));
	if (options.enabled !== undefined) {
		conditions.push(eq(skillSchedules.enabled, options.enabled));
	}
	return db
		.select({ ...getColumns(skillSchedules), skillContent: linkedSkillContent })
		.from(skillSchedules)
		.where(and(...conditions))
		.orderBy(asc(skillSchedules.nextFireAt))
		.limit(Math.min(Math.max(options.limit ?? 100, 1), 200));
}

export async function listSkillSchedulesPage(
	db: DbClient,
	organizationId: string,
	options: {
		enabled?: boolean;
		limit?: number;
		offset?: number;
		query?: string;
		skillId?: string;
		tediId?: string;
		/** Leave out schedules whose params mention this id (a private project or its Work). */
		excludeParamsReferenceId?: string;
	},
): Promise<{
	schedules: (SkillSchedule & {
		skillTitle: string | null;
		skillContent: string | null;
		lifecycleState: SkillEntry["lifecycleState"];
		pausedTediName: string | null;
		tediName: string | null;
		tediOwnerUserId: string | null;
	})[];
	total: number;
}> {
	const conditions = [
		eq(skillSchedules.organizationId, organizationId),
		sql`not exists (select 1 from ${skillEntries} where ${skillEntries.id} = ${skillSchedules.skillId} and ${skillEntries.organizationId} = ${skillSchedules.organizationId} and ${skillEntries.lifecycleState} = 'archived')`,
	];
	if (options.excludeParamsReferenceId) {
		conditions.push(
			...paramsReferenceExclusion(options.excludeParamsReferenceId),
		);
	}
	if (options.enabled !== undefined) {
		conditions.push(eq(skillSchedules.enabled, options.enabled));
	}
	if (options.skillId) {
		conditions.push(eq(skillSchedules.skillId, options.skillId));
	}
	if (options.tediId) {
		conditions.push(eq(skillSchedules.tediId, options.tediId));
	}
	const query = options.query?.trim().toLowerCase();
	if (query) {
		conditions.push(sql`(
			strpos(lower(${skillSchedules.cron}), ${query}) > 0
			OR EXISTS (
				SELECT 1 FROM ${skillEntries}
				WHERE ${skillEntries.id} = ${skillSchedules.skillId}
				AND (
					strpos(lower(${skillEntries.title}), ${query}) > 0
					OR strpos(lower(coalesce(${skillEntries.slug}, '')), ${query}) > 0
					OR strpos(lower(coalesce(${skillEntries.description}, '')), ${query}) > 0
				)
			)
		)`);
	}
	const whereClause = and(...conditions);
	const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
	const offset = Math.max(options.offset ?? 0, 0);
	const [schedules, total] = await Promise.all([
		db
			.select({
				...getColumns(skillSchedules),
				tediOwnerUserId: tedis.ownerUserId,
				skillContent: linkedSkillContent,
				pausedTediName: sql<
					string | null
				>`case when ${tedis.status} = 'paused' then coalesce(${tedis.displayName}, ${tedis.name}) end`.as(
					"paused_tedi_name",
				),
				tediName: sql<
					string | null
				>`coalesce(${tedis.displayName}, ${tedis.name})`.as("tedi_name"),
				skillTitle: sql<
					string | null
				>`(select ${skillEntries.title} from ${skillEntries} where ${skillEntries.id} = ${skillSchedules.skillId} and ${skillEntries.organizationId} = ${skillSchedules.organizationId})`,
				lifecycleState: sql<
					SkillEntry["lifecycleState"]
				>`(select ${skillEntries.lifecycleState} from ${skillEntries} where ${skillEntries.id} = ${skillSchedules.skillId} and ${skillEntries.organizationId} = ${skillSchedules.organizationId})`,
			})
			.from(skillSchedules)
			.leftJoin(
				tedis,
				and(
					eq(tedis.id, skillSchedules.tediId),
					eq(tedis.organizationId, skillSchedules.organizationId),
				),
			)
			.where(whereClause)
			.orderBy(asc(skillSchedules.nextFireAt), asc(skillSchedules.skillId))
			.limit(limit)
			.offset(offset),
		db.$count(skillSchedules, whereClause),
	]);
	return { schedules, total };
}
