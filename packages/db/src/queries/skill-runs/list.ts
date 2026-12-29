import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	and,
	desc,
	eq,
	gt,
	inArray,
	isNull,
	ne,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";
import { skillEntries, skillRuns } from "../../schema-pg/tables/skills";
import {
	skillRunFilterConditions,
	type SkillRunListFilters,
	skillRunSummaryProjection,
	skillRunSummarySelect,
} from "./list-builders";
import { boundedRunLimit, type SkillRunRuntimeEnvironment } from "./shared";
import { pgTextArray } from "../../core-store/pg-sql";

export interface ListSkillRunsForTediOptions extends SkillRunListFilters {
	limit?: number;
	offset?: number;
	/** Omit private run inputs from a read-only capture inventory. */
	metadataOnly?: boolean;
	skillId?: string;
}

export interface SkillRunSummaryRow {
	id: string;
	organizationId: string;
	skillId: string;
	tediId: string;
	workflowInstanceId: string;
	runtimeEnvironment: SkillRunRuntimeEnvironment;
	lastReconciledAt: string | null;
	executionEpoch: number;
	restartRequestedAt: string | null;
	workflowRetiredAt: string | null;
	status: typeof skillRuns.$inferSelect.status;
	params: Record<string, JsonValue> | null;
	capabilityManifest: Record<string, JsonValue> | null;
	skillSlug: string | null;
	skillRevision: number | null;
	startedAt: string | null;
	completedAt: string | null;
	pausedAt: string | null;
	createdBy: string | null;
	hasResult: boolean | number;
	hasError: boolean | number;
	outcome: "delivered" | "progressed" | "blocked" | "no_action" | null;
	workItemId: string | null;
	/** What started the run, read from `certification` and `createdBy`. */
	trigger: SkillRunTrigger | null;
	/** The start of the stored error, at most 400 characters. */
	errorPreview: string | null;
	/** The result's own summary text, at most 300 characters. */
	resultSummary: string | null;
	/** For a completed run: whether its result reports a passed test. */
	testPassed: boolean | null;
}

export type SkillRunTrigger = "scheduled" | "manual" | "agent" | "test";

export async function listSkillRunsForTedi(
	db: DbClient,
	organizationId: string,
	tediId: string,
	runtimeEnvironment: SkillRunRuntimeEnvironment,
	options?: ListSkillRunsForTediOptions,
): Promise<SkillRunSummaryRow[]> {
	const conditions = [
		eq(skillRuns.organizationId, organizationId),
		eq(skillRuns.tediId, tediId),
		eq(skillRuns.runtimeEnvironment, runtimeEnvironment),
	];
	if (options?.skillId) conditions.push(eq(skillRuns.skillId, options.skillId));
	conditions.push(...skillRunFilterConditions(db, options));

	return db
		.select(skillRunSummaryProjection(options?.metadataOnly))
		.from(skillRuns)
		.where(and(...conditions))
		.orderBy(desc(skillRuns.startedAt), desc(skillRuns.id))
		.limit(boundedRunLimit(options?.limit, 50))
		.offset(Math.max(options?.offset ?? 0, 0));
}

export interface ListSkillRunsForSkillOptions extends SkillRunListFilters {
	limit?: number;
	offset?: number;
	metadataOnly?: boolean;
}

export async function listSkillRunsForSkill(
	db: DbClient,
	organizationId: string,
	skillId: string,
	runtimeEnvironment: SkillRunRuntimeEnvironment,
	options?: ListSkillRunsForSkillOptions,
): Promise<SkillRunSummaryRow[]> {
	const conditions = [
		eq(skillRuns.organizationId, organizationId),
		eq(skillRuns.skillId, skillId),
		eq(skillRuns.runtimeEnvironment, runtimeEnvironment),
	];
	conditions.push(...skillRunFilterConditions(db, options));

	return db
		.select(skillRunSummaryProjection(options?.metadataOnly))
		.from(skillRuns)
		.where(and(...conditions))
		.orderBy(desc(skillRuns.startedAt), desc(skillRuns.id))
		.limit(boundedRunLimit(options?.limit, 50))
		.offset(Math.max(options?.offset ?? 0, 0));
}

export interface ListSkillRunsForOrgOptions extends SkillRunListFilters {
	limit?: number;
	offset?: number;
	metadataOnly?: boolean;
}

/**
 * Org-wide fleet view: recent runs across every tedi and skill in the
 * organization. Summary rows carry skillSlug/skillRevision so the list is
 * self-describing without per-skill lookups.
 */
export async function listSkillRunsForOrg(
	db: DbClient,
	organizationId: string,
	runtimeEnvironment: SkillRunRuntimeEnvironment,
	options?: ListSkillRunsForOrgOptions,
): Promise<SkillRunSummaryRow[]> {
	const conditions = [
		eq(skillRuns.organizationId, organizationId),
		eq(skillRuns.runtimeEnvironment, runtimeEnvironment),
	];
	conditions.push(...skillRunFilterConditions(db, options));

	return db
		.select(skillRunSummaryProjection(options?.metadataOnly))
		.from(skillRuns)
		.where(and(...conditions))
		.orderBy(desc(skillRuns.startedAt), desc(skillRuns.id))
		.limit(boundedRunLimit(options?.limit, 50))
		.offset(Math.max(options?.offset ?? 0, 0));
}

/** The summary rows of runs a list already returned, read again after a change. */
export async function listSkillRunsByIds(
	db: DbClient,
	organizationId: string,
	runIds: string[],
	runtimeEnvironment: SkillRunRuntimeEnvironment,
): Promise<SkillRunSummaryRow[]> {
	if (runIds.length === 0) return [];
	return db
		.select(skillRunSummarySelect())
		.from(skillRuns)
		.where(
			and(
				eq(skillRuns.organizationId, organizationId),
				eq(skillRuns.runtimeEnvironment, runtimeEnvironment),
				// bound-params: at most the five runs one list request reconciles
				inArray(skillRuns.id, runIds),
			),
		);
}

/**
 * Failed workflow runs that still represent actionable retry work.
 *
 * Archived skill revisions and failures followed by a successful run of the
 * same or a newer revision for the same skill slug + tedi are historical
 * evidence, not queue entries. Filter them before LIMIT so stale history
 * cannot crowd current failures out of the bounded operator inbox.
 */
export async function listSkillWorkflowRetryCandidateRuns(
	db: DbClient,
	organizationId: string,
	runtimeEnvironment: SkillRunRuntimeEnvironment,
	limit?: number,
): Promise<SkillRunSummaryRow[]> {
	const successfulRun = alias(skillRuns, "successful_skill_run");

	return db
		.select(skillRunSummarySelect())
		.from(skillRuns)
		.innerJoin(
			skillEntries,
			and(
				eq(skillEntries.id, skillRuns.skillId),
				eq(skillEntries.organizationId, skillRuns.organizationId),
			),
		)
		.where(
			and(
				eq(skillRuns.organizationId, organizationId),
				eq(skillRuns.runtimeEnvironment, runtimeEnvironment),
				eq(skillRuns.status, "failed"),
				isNull(skillRuns.workflowRetiredAt),
				isNull(skillRuns.restartRequestedAt),
				ne(skillEntries.lifecycleState, "archived"),
				notExists(
					db
						.select({ id: successfulRun.id })
						.from(successfulRun)
						.where(
							and(
								eq(successfulRun.organizationId, skillRuns.organizationId),
								eq(
									successfulRun.runtimeEnvironment,
									skillRuns.runtimeEnvironment,
								),
								eq(successfulRun.tediId, skillRuns.tediId),
								eq(successfulRun.skillSlug, skillRuns.skillSlug),
								eq(successfulRun.status, "completed"),
								or(
									gt(successfulRun.skillRevision, skillRuns.skillRevision),
									and(
										eq(successfulRun.skillRevision, skillRuns.skillRevision),
										gt(successfulRun.startedAt, skillRuns.startedAt),
									),
								),
							),
						),
				),
			),
		)
		.orderBy(desc(skillRuns.startedAt))
		.limit(boundedRunLimit(limit, 50));
}

/**
 * Return the latest execution snapshot for each requested skill in one bounded
 * tenant/environment-scoped read. A global "recent runs" sample is not enough:
 * a busy skill could otherwise hide the only evidence for a quieter one.
 */
export async function listLatestSkillRunsForSkills(
	db: DbClient,
	organizationId: string,
	skillIds: string[],
	runtimeEnvironment: SkillRunRuntimeEnvironment,
): Promise<SkillRunSummaryRow[]> {
	const ids = [...new Set(skillIds)];
	if (ids.length === 0) return [];
	const ranked = db.$with("latest_skill_runs").as(
		db
			.select({
				...skillRunSummarySelect(),
				position:
					sql<number>`row_number() OVER (PARTITION BY ${skillRuns.skillId} ORDER BY ${skillRuns.startedAt} DESC, ${skillRuns.id} DESC)`.as(
						"position",
					),
			})
			.from(skillRuns)
			.where(
				and(
					eq(skillRuns.organizationId, organizationId),
					sql`${skillRuns.skillId} = ANY(${pgTextArray(ids)}::text[])`,
					eq(skillRuns.runtimeEnvironment, runtimeEnvironment),
					sql`${skillRuns.startedAt} IS NOT NULL`,
					sql`${skillRuns.status} <> 'skipped'`,
				),
			),
	);
	const rows = await db
		.with(ranked)
		.select()
		.from(ranked)
		.where(eq(ranked.position, 1))
		.orderBy(desc(ranked.startedAt), desc(ranked.id));
	return rows.map(({ position: _, ...row }) => row);
}
