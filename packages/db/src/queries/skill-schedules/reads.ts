import { and, asc, eq, getColumns, sql, type SQLWrapper } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import {
	type SkillEntry,
	type SkillSchedule,
	skillEntries as d1SkillEntries,
	skillSchedules as d1SkillSchedules,
} from "../../schema/cognitive";
import { workItems as d1WorkItems } from "../../schema/work-items";

export async function getSkillSchedule(
	db: DbClient,
	skillId: string,
	organizationId?: string,
): Promise<SkillSchedule | undefined> {
	const skillSchedules = coreTable(db, d1SkillSchedules);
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
function paramsReferenceExclusion(db: DbClient, referenceId: string) {
	const skillSchedules = coreTable(db, d1SkillSchedules);
	const workItems = coreTable(db, d1WorkItems);
	const params =
		coreStore(db) === "postgres"
			? sql`coalesce(${skillSchedules.params}::text, '')`
			: sql`coalesce(${skillSchedules.params}, '')`;
	return [
		sql`${position(db, params, referenceId)} = 0`,
		sql`NOT EXISTS (
			SELECT 1 FROM ${workItems}
			WHERE ${workItems.orgId} = ${skillSchedules.organizationId}
				AND ${workItems.projectId} = ${referenceId}
				AND ${position(db, params, workItems.id)} > 0
		)`,
	];
}

/** 1-based substring position; 0 when absent. */
function position(db: DbClient, text: SQLWrapper, part: SQLWrapper | string) {
	return coreStore(db) === "postgres"
		? sql`strpos(${text}, ${part})`
		: sql`instr(${text}, ${part})`;
}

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
): Promise<SkillSchedule[]> {
	const skillEntries = coreTable(db, d1SkillEntries);
	const skillSchedules = coreTable(db, d1SkillSchedules);
	const conditions = [
		eq(skillSchedules.organizationId, organizationId),
		sql`not exists (select 1 from ${skillEntries} where ${skillEntries.id} = ${skillSchedules.skillId} and ${skillEntries.organizationId} = ${skillSchedules.organizationId} and ${skillEntries.lifecycleState} = 'archived')`,
	];
	if (options.excludeParamsReferenceId) {
		conditions.push(
			...paramsReferenceExclusion(db, options.excludeParamsReferenceId),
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
		.select()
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
		lifecycleState: SkillEntry["lifecycleState"];
	})[];
	total: number;
}> {
	const skillEntries = coreTable(db, d1SkillEntries);
	const skillSchedules = coreTable(db, d1SkillSchedules);
	const conditions = [
		eq(skillSchedules.organizationId, organizationId),
		sql`not exists (select 1 from ${skillEntries} where ${skillEntries.id} = ${skillSchedules.skillId} and ${skillEntries.organizationId} = ${skillSchedules.organizationId} and ${skillEntries.lifecycleState} = 'archived')`,
	];
	if (options.excludeParamsReferenceId) {
		conditions.push(
			...paramsReferenceExclusion(db, options.excludeParamsReferenceId),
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
		// A substring position, not LIKE: D1 caps a LIKE/GLOB pattern at 50 bytes, so a
		// 48+ character search failed as a D1_ERROR. The position takes the bound
		// substring at any length and needs no wildcard escaping.
		conditions.push(sql`(
			${position(db, sql`lower(${skillSchedules.cron})`, query)} > 0
			OR EXISTS (
				SELECT 1 FROM ${skillEntries}
				WHERE ${skillEntries.id} = ${skillSchedules.skillId}
				AND (
					${position(db, sql`lower(${skillEntries.title})`, query)} > 0
					OR ${position(db, sql`lower(coalesce(${skillEntries.slug}, ''))`, query)} > 0
					OR ${position(db, sql`lower(coalesce(${skillEntries.description}, ''))`, query)} > 0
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
				skillTitle: sql<
					string | null
				>`(select ${skillEntries.title} from ${skillEntries} where ${skillEntries.id} = ${skillSchedules.skillId} and ${skillEntries.organizationId} = ${skillSchedules.organizationId})`,
				lifecycleState: sql<
					SkillEntry["lifecycleState"]
				>`(select ${skillEntries.lifecycleState} from ${skillEntries} where ${skillEntries.id} = ${skillSchedules.skillId} and ${skillEntries.organizationId} = ${skillSchedules.organizationId})`,
			})
			.from(skillSchedules)
			.where(whereClause)
			.orderBy(asc(skillSchedules.nextFireAt), asc(skillSchedules.skillId))
			.limit(limit)
			.offset(offset),
		db.$count(skillSchedules, whereClause),
	]);
	return { schedules, total };
}
