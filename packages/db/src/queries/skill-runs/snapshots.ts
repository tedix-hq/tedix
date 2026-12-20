import { and, asc, desc, eq, getColumns, inArray, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore, jsonRead } from "../../core-store/dialect";
import {
	type SkillRun,
	type SkillRunStatus,
	skillRuns as d1SkillRuns,
} from "../../schema/cognitive";
import {
	boundedRunLimit,
	pinnedWorkflowSource,
	skillRunEnvironmentCondition,
	type SkillRunRuntimeEnvironment,
} from "./shared";

export interface ReportedSkillRunRow {
	id: string;
	executionEpoch: number;
	status: SkillRunStatus;
	startedAt: string | null;
	completedAt: string | null;
	cards: number | null;
	summary: string | null;
	error: string | null;
}

/**
 * The latest finished run of a skill that did work, for a one-line "last run"
 * report. Runs whose result status is one of `skippedResultStatuses` (a
 * scheduled workflow that stopped because the fire was not one of its local
 * times) are left out. Only the bounded `cards`, `summary` and error head are
 * read, never the whole result.
 */
export async function getLatestReportedSkillRun(
	db: DbClient,
	params: {
		organizationId: string;
		skillId: string;
		runtimeEnvironment: SkillRunRuntimeEnvironment;
		skippedResultStatuses: readonly string[];
	},
): Promise<ReportedSkillRunRow | undefined> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const resultStatus = sql`coalesce(${jsonRead(db, skillRuns.result, ["status"])}, '')`;
	const [row] = await db
		.select({
			id: skillRuns.id,
			executionEpoch: skillRuns.executionEpoch,
			status: skillRuns.status,
			startedAt: skillRuns.startedAt,
			completedAt: skillRuns.completedAt,
			cards: (coreStore(db) === "postgres"
				? sql<
						number | null
					>`CASE WHEN ${jsonRead(db, skillRuns.result, ["cards"], "number")} = trunc(${jsonRead(db, skillRuns.result, ["cards"], "number")}) THEN ${jsonRead(db, skillRuns.result, ["cards"], "number")} END`.mapWith(
						Number,
					)
				: sql<number | null>`case
				when json_type(${skillRuns.result}, '$.cards') = 'integer'
				then json_extract(${skillRuns.result}, '$.cards')
				else null
			end`
			).as("reported_cards"),
			summary: (coreStore(db) === "postgres"
				? sql<
						string | null
					>`CASE WHEN jsonb_typeof(${jsonRead(db, skillRuns.result, ["summary"], "json")}) = 'string' THEN substr(${jsonRead(db, skillRuns.result, ["summary"])}, 1, 600) END`
				: sql<string | null>`case
				when json_type(${skillRuns.result}, '$.summary') = 'text'
				then substr(json_extract(${skillRuns.result}, '$.summary'), 1, 600)
				else null
			end`
			).as("reported_summary"),
			error: sql<string | null>`substr(${skillRuns.error}, 1, 600)`.as(
				"reported_error",
			),
		})
		.from(skillRuns)
		.where(
			and(
				eq(skillRuns.organizationId, params.organizationId),
				eq(skillRuns.skillId, params.skillId),
				skillRunEnvironmentCondition(db, params.runtimeEnvironment),
				inArray(skillRuns.status, ["completed", "failed"]),
				...(params.skippedResultStatuses.length > 0
					? [
							sql`NOT (${anyIds(db, resultStatus, params.skippedResultStatuses)})`,
						]
					: []),
			),
		)
		.orderBy(
			desc(sql`coalesce(${skillRuns.completedAt}, ${skillRuns.startedAt})`),
			desc(skillRuns.id),
		)
		.limit(1);
	return row;
}

export interface ListSkillRunSnapshotsOptions {
	limit?: number;
	tediId?: string;
	status?: SkillRunStatus;
}

/**
 * Read run-pinned workflow snapshots for revision inspection.
 *
 * These are observed/executed revisions, not a general skill edit history:
 * a row exists only after a workflow was dispatched. Organization scope is
 * mandatory because the pinned source and SKILL.md may contain tenant data.
 */
export async function listSkillRunSnapshotsForSkill(
	db: DbClient,
	organizationId: string,
	skillId: string,
	runtimeEnvironment: SkillRunRuntimeEnvironment,
	options?: ListSkillRunSnapshotsOptions,
): Promise<SkillRun[]> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const conditions = [
		eq(skillRuns.organizationId, organizationId),
		eq(skillRuns.skillId, skillId),
		skillRunEnvironmentCondition(db, runtimeEnvironment),
	];
	if (options?.tediId) conditions.push(eq(skillRuns.tediId, options.tediId));
	if (options?.status) conditions.push(eq(skillRuns.status, options.status));

	return db
		.select({ ...getColumns(skillRuns), workflowSource: pinnedWorkflowSource })
		.from(skillRuns)
		.where(and(...conditions))
		.orderBy(desc(skillRuns.startedAt))
		.limit(boundedRunLimit(options?.limit, 100));
}

export type FailedSkillRunEventRow = Pick<
	SkillRun,
	"id" | "skillId" | "tediId" | "workItemId" | "executionEpoch"
> & {
	completedAt: string;
	errorClass: "admission" | "execution";
};

/**
 * Org-scoped ascending keyset read of failed runs, projected as the
 * `skill.run.failed` MCP event. Only a coarse error class leaves this query;
 * the stored error message and stack never do.
 */
export async function listFailedSkillRunEvents(
	db: DbClient,
	p: {
		organizationId: string;
		after: { at: string; id: string } | null;
		tediId?: string;
		skillId?: string;
		limit: number;
	},
): Promise<FailedSkillRunEventRow[]> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const rows = await db
		.select({
			id: skillRuns.id,
			skillId: skillRuns.skillId,
			tediId: skillRuns.tediId,
			workItemId: skillRuns.workItemId,
			executionEpoch: skillRuns.executionEpoch,
			completedAt: skillRuns.completedAt,
			errorClass: sql<
				"admission" | "execution"
			>`CASE WHEN substr(coalesce(${skillRuns.error}, ''), 1, 19) = 'WORKFLOW_ADMISSION_' THEN 'admission' ELSE 'execution' END`.as(
				"error_class",
			),
		})
		.from(skillRuns)
		.where(
			and(
				eq(skillRuns.organizationId, p.organizationId),
				eq(skillRuns.status, "failed"),
				sql`${skillRuns.completedAt} IS NOT NULL`,
				p.tediId ? eq(skillRuns.tediId, p.tediId) : undefined,
				p.skillId ? eq(skillRuns.skillId, p.skillId) : undefined,
				p.after
					? sql`(${skillRuns.completedAt}>${p.after.at} OR (${skillRuns.completedAt}=${p.after.at} AND ${skillRuns.id}>${p.after.id}))`
					: undefined,
			),
		)
		.orderBy(asc(skillRuns.completedAt), asc(skillRuns.id))
		.limit(p.limit);
	return rows.map((row) => ({ ...row, completedAt: row.completedAt ?? "" }));
}

/** Newest failed-run position in the org, used to poll "from now". */
export async function getLatestFailedSkillRunPosition(
	db: DbClient,
	organizationId: string,
): Promise<{ at: string; id: string } | null> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const [row] = await db
		.select({ at: skillRuns.completedAt, id: skillRuns.id })
		.from(skillRuns)
		.where(
			and(
				eq(skillRuns.organizationId, organizationId),
				eq(skillRuns.status, "failed"),
				sql`${skillRuns.completedAt} IS NOT NULL`,
			),
		)
		.orderBy(desc(skillRuns.completedAt), desc(skillRuns.id))
		.limit(1);
	return row?.at ? { at: row.at, id: row.id } : null;
}
