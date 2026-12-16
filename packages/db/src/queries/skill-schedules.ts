import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { validateSkillSchedulePolicy } from "@tedix/api-contract/utils/skill-schedule";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { and, asc, eq, getColumns, gte, isNull, lte, sql } from "drizzle-orm";
import { parseDocument } from "yaml";
import type { SQLWrapper } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import {
	type SkillEntry,
	type SkillSchedule,
	skillEntries as d1SkillEntries,
	skillRuns as d1SkillRuns,
	skillSchedules as d1SkillSchedules,
} from "../schema/cognitive";
import { workItems as d1WorkItems } from "../schema/work-items";
import { toJsonRecord } from "../utils/json";

/** Persist the pause in the manifest so restoring a skill cannot resume it. */
export function disableSkillScheduleInContent(content: string): string {
	const match = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(content);
	if (!match) return content;
	const doc = parseDocument(match[2]!);
	if (doc.errors.length) throw new Error("Skill frontmatter is invalid");
	if (!doc.hasIn(["capabilities", "schedule", "cron"])) return content;
	doc.setIn(["capabilities", "schedule", "enabled"], false);
	const newline = match[1]!.includes("\r\n") ? "\r\n" : "\n";
	return (
		match[1] +
		doc.toString().trimEnd().replace(/\n/g, newline) +
		match[3] +
		content.slice(match[0].length)
	);
}

export async function upsertSkillSchedule(
	db: DbClient,
	input: {
		organizationId: string;
		skillId: string;
		tediId: string;
		cron: string;
		params: Record<string, JsonValue>;
		enabled: boolean;
		nextFireAt: string;
	},
): Promise<SkillSchedule> {
	const skillSchedules = coreTable(db, d1SkillSchedules);
	const now = new Date().toISOString();
	await db
		.insert(skillSchedules)
		.values({
			id: crypto.randomUUID(),
			...input,
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: skillSchedules.skillId,
			set: {
				organizationId: input.organizationId,
				tediId: input.tediId,
				cron: input.cron,
				params: input.params,
				enabled: input.enabled,
				nextFireAt: input.nextFireAt,
				lastError: null,
				lastBudgetBlockedAt: null,
				lastBudgetBlockedReason: null,
				lastBudgetResetAt: null,
				lastBudgetAdmissionClass: null,
				updatedAt: now,
			},
		});
	const [row] = await db
		.select()
		.from(skillSchedules)
		.where(eq(skillSchedules.skillId, input.skillId))
		.limit(1);
	if (!row) throw new Error("skill schedule upsert did not return a row");
	return row;
}

/**
 * Write the schedule row a skill earns when verified runs promote it out of
 * draft. Drafts get no row, so without this a skill activated by its own runs
 * never fires until someone edits it. A paused row resumes from the manifest; a
 * manifest without a valid schedule or a skill without an owning tedi writes
 * nothing.
 */
export async function insertActivatedSkillSchedule(
	db: DbClient,
	entry: Pick<
		SkillEntry,
		"id" | "organizationId" | "tediId" | "content" | "tags"
	>,
	now: number = Date.now(),
): Promise<boolean> {
	const skillSchedules = coreTable(db, d1SkillSchedules);
	if (!entry.tediId || entry.tags?.includes("workflow-improvement"))
		return false;
	const { schedule, issues } = validateSkillSchedulePolicy(entry.content ?? "");
	if (!schedule || issues.length > 0) return false;
	const timestamp = new Date(now).toISOString();
	const inserted = await db
		.insert(skillSchedules)
		.values({
			id: crypto.randomUUID(),
			organizationId: entry.organizationId,
			skillId: entry.id,
			tediId: entry.tediId,
			cron: schedule.cron,
			params: toJsonRecord(schedule.params),
			enabled: schedule.enabled,
			nextFireAt: nextSkillScheduleFireAt(schedule.cron, now),
			createdAt: timestamp,
			updatedAt: timestamp,
		})
		.onConflictDoUpdate({
			target: skillSchedules.skillId,
			set: {
				enabled: schedule.enabled,
				nextFireAt: nextSkillScheduleFireAt(schedule.cron, now),
				updatedAt: timestamp,
			},
		})
		.returning({ id: skillSchedules.id });
	return inserted.length > 0;
}

/** Pause an existing timer without discarding its next fire or manifest intent. */
export async function pauseSkillSchedule(
	db: DbClient,
	skillId: string,
	organizationId: string,
): Promise<void> {
	const skillSchedules = coreTable(db, d1SkillSchedules);
	await db
		.update(skillSchedules)
		.set({ enabled: false, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(skillSchedules.skillId, skillId),
				eq(skillSchedules.organizationId, organizationId),
			),
		);
}

export async function deleteSkillSchedule(
	db: DbClient,
	skillId: string,
	organizationId?: string,
): Promise<void> {
	const skillSchedules = coreTable(db, d1SkillSchedules);
	await db
		.delete(skillSchedules)
		.where(
			and(
				eq(skillSchedules.skillId, skillId),
				organizationId
					? eq(skillSchedules.organizationId, organizationId)
					: undefined,
			),
		);
}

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

export async function listDueSkillSchedules(
	db: DbClient,
	now: string,
	limit = 50,
): Promise<SkillSchedule[]> {
	const skillEntries = coreTable(db, d1SkillEntries);
	const skillSchedules = coreTable(db, d1SkillSchedules);
	return db
		.select()
		.from(skillSchedules)
		.where(
			and(
				eq(skillSchedules.enabled, true),
				lte(skillSchedules.nextFireAt, now),
				sql`exists (select 1 from ${skillEntries} where ${skillEntries.id} = ${skillSchedules.skillId} and ${skillEntries.organizationId} = ${skillSchedules.organizationId} and coalesce(${skillEntries.lifecycleState}, 'draft') <> 'archived')`,
			),
		)
		.orderBy(asc(skillSchedules.nextFireAt))
		.limit(Math.min(Math.max(limit, 1), 200));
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

/** Move a legacy timer to its local slot without inventing a run or erasing its history. */
export async function advanceSkillScheduleToSlot(
	db: DbClient,
	schedule: SkillSchedule,
	nextFireAt: string,
): Promise<void> {
	const skillSchedules = coreTable(db, d1SkillSchedules);
	await db
		.update(skillSchedules)
		.set({ nextFireAt, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(skillSchedules.id, schedule.id),
				eq(skillSchedules.organizationId, schedule.organizationId),
				eq(skillSchedules.nextFireAt, schedule.nextFireAt),
			),
		);
}

/** Only migrate the exact generated guard, fenced against concurrent skill edits. */
export async function migrateFactorySlotGuard(
	db: DbClient,
	skill: Pick<SkillEntry, "id" | "organizationId" | "revision" | "files">,
	files: NonNullable<SkillEntry["files"]>,
): Promise<boolean> {
	const skillEntries = coreTable(db, d1SkillEntries);
	const applied = await db
		.update(skillEntries)
		.set({
			files,
			revision: skill.revision + 1,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(skillEntries.id, skill.id),
				eq(skillEntries.organizationId, skill.organizationId),
				eq(skillEntries.revision, skill.revision),
				eq(skillEntries.files, skill.files!),
			),
		)
		.returning({ id: skillEntries.id });
	return applied.length === 1;
}

export async function recordSkillScheduleDispatch(
	db: DbClient,
	input: {
		scheduleId: string;
		scheduledFireAt: string;
		nextFireAt: string;
		runId: string;
	},
): Promise<void> {
	const skillSchedules = coreTable(db, d1SkillSchedules);
	await db
		.update(skillSchedules)
		.set({
			lastFireAt: input.scheduledFireAt,
			lastRunId: input.runId,
			lastError: null,
			lastBudgetBlockedAt: null,
			lastBudgetBlockedReason: null,
			lastBudgetResetAt: null,
			lastBudgetAdmissionClass: null,
			nextFireAt: input.nextFireAt,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(skillSchedules.id, input.scheduleId),
				eq(skillSchedules.nextFireAt, input.scheduledFireAt),
			),
		);
}

/**
 * Advance a schedule PAST the current occurrence WITHOUT dispatching a run,
 * because the owning tedi's background inference budget is exhausted for the
 * day (a dispatch would only be rejected at provider admission). Mirrors
 * {@link recordSkillScheduleDispatch}'s CAS on `nextFireAt` so a concurrent
 * scanner cannot double-advance, but records machine-readable budget state
 * separately from `lastError` and leaves `lastRunId` untouched. Advancing to
 * the next occurrence — rather than leaving the row due — is what makes the
 * suppression self-releasing: each subsequent occurrence re-probes the budget
 * and dispatches once the window resets.
 */
export async function recordSkillScheduleSuppressed(
	db: DbClient,
	input: {
		scheduleId: string;
		scheduledFireAt: string;
		nextFireAt: string;
		reason: string;
		resetAt: string;
		admissionClass: "background" | "governed_learning";
	},
): Promise<void> {
	const skillSchedules = coreTable(db, d1SkillSchedules);
	await db
		.update(skillSchedules)
		.set({
			lastFireAt: input.scheduledFireAt,
			lastError: null,
			lastBudgetBlockedAt: input.scheduledFireAt,
			lastBudgetBlockedReason: input.reason.slice(0, 1_000),
			lastBudgetResetAt: input.resetAt,
			lastBudgetAdmissionClass: input.admissionClass,
			nextFireAt: input.nextFireAt,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(skillSchedules.id, input.scheduleId),
				eq(skillSchedules.nextFireAt, input.scheduledFireAt),
			),
		);
}

/** Enabled schedules that fired since `since` and whose latest scheduled run failed. */
export async function listSchedulesWithFailedLastRun(
	db: DbClient,
	since: string,
	limit = 50,
) {
	const skillRuns = coreTable(db, d1SkillRuns);
	const skillSchedules = coreTable(db, d1SkillSchedules);
	return db
		.select({
			schedule: skillSchedules,
			runError: skillRuns.error,
			runStartedAt: skillRuns.startedAt,
		})
		.from(skillSchedules)
		.innerJoin(
			skillRuns,
			and(
				eq(skillRuns.id, skillSchedules.lastRunId),
				eq(skillRuns.organizationId, skillSchedules.organizationId),
			),
		)
		.where(
			and(
				eq(skillSchedules.enabled, true),
				gte(skillSchedules.lastFireAt, since),
				eq(skillRuns.status, "failed"),
				eq(skillRuns.createdBy, "schedule"),
			),
		)
		.limit(Math.min(Math.max(limit, 1), 200));
}

/** Point the schedule at its retry run, unless another scan already did. */
export async function recordSkillScheduleRetry(
	db: DbClient,
	input: { scheduleId: string; failedRunId: string; runId: string },
): Promise<void> {
	const skillSchedules = coreTable(db, d1SkillSchedules);
	await db
		.update(skillSchedules)
		.set({
			lastRunId: input.runId,
			lastError: null,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(skillSchedules.id, input.scheduleId),
				eq(skillSchedules.lastRunId, input.failedRunId),
			),
		);
}

export async function recordSkillScheduleError(
	db: DbClient,
	schedule: SkillSchedule,
	error: string,
	nextFireAt?: string,
): Promise<void> {
	const skillSchedules = coreTable(db, d1SkillSchedules);
	await db
		.update(skillSchedules)
		.set({
			lastError: error.slice(0, 1_000),
			nextFireAt,
			lastBudgetBlockedAt: null,
			lastBudgetBlockedReason: null,
			lastBudgetResetAt: null,
			lastBudgetAdmissionClass: null,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(skillSchedules.id, schedule.id),
				eq(skillSchedules.organizationId, schedule.organizationId),
				eq(skillSchedules.enabled, schedule.enabled),
				eq(skillSchedules.nextFireAt, schedule.nextFireAt),
				schedule.updatedAt === null
					? isNull(skillSchedules.updatedAt)
					: eq(skillSchedules.updatedAt, schedule.updatedAt),
			),
		);
}
