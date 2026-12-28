import { and, asc, desc, eq, getColumns, inArray, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { skillRuns } from "../../schema-pg/tables/skills";
import {
	boundedRunLimit,
	pinnedWorkflowSource,
	type SkillRunRuntimeEnvironment,
} from "./shared";
import { pgTextArray } from "../../core-store/pg-sql";

type SkillRun = typeof skillRuns.$inferSelect;
type SkillRunStatus = SkillRun["status"];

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
	const { result } = skillRuns;
	const resultStatus = sql`coalesce(${result} ->> 'status', '')`;
	const cards = sql`CASE WHEN jsonb_typeof(${result} -> 'cards') = 'number' THEN (${result} ->> 'cards')::numeric END`;
	const [row] = await db
		.select({
			id: skillRuns.id,
			executionEpoch: skillRuns.executionEpoch,
			status: skillRuns.status,
			startedAt: skillRuns.startedAt,
			completedAt: skillRuns.completedAt,
			cards: sql<
				number | null
			>`CASE WHEN ${cards} = trunc(${cards}) THEN ${cards} END`
				.mapWith(Number)
				.as("reported_cards"),
			summary: sql<
				string | null
			>`CASE WHEN jsonb_typeof(${result} -> 'summary') = 'string' THEN substr(${result} ->> 'summary', 1, 600) END`.as(
				"reported_summary",
			),
			error: sql<string | null>`substr(${skillRuns.error}, 1, 600)`.as(
				"reported_error",
			),
		})
		.from(skillRuns)
		.where(
			and(
				eq(skillRuns.organizationId, params.organizationId),
				eq(skillRuns.skillId, params.skillId),
				eq(skillRuns.runtimeEnvironment, params.runtimeEnvironment),
				inArray(skillRuns.status, ["completed", "failed"]),
				params.skippedResultStatuses.length > 0
					? sql`${resultStatus} <> ALL(${pgTextArray(params.skippedResultStatuses)}::text[])`
					: undefined,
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
	const conditions = [
		eq(skillRuns.organizationId, organizationId),
		eq(skillRuns.skillId, skillId),
		eq(skillRuns.runtimeEnvironment, runtimeEnvironment),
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
