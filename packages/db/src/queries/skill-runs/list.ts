import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	and,
	desc,
	eq,
	exists,
	gt,
	isNull,
	ne,
	notExists,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	booleanValue,
	coreStore,
	jsonRead,
	likeText,
} from "../../core-store/dialect";
import {
	type SkillRunStatus,
	skillEntries as d1SkillEntries,
	skillRunArtifacts as d1SkillRunArtifacts,
	skillRuns as d1SkillRuns,
} from "../../schema/cognitive";
import {
	boundedRunLimit,
	skillRunEnvironmentCondition,
	type SkillRunRuntimeEnvironment,
} from "./shared";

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
	status: SkillRunStatus;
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
}

export type SkillRunTrigger = "scheduled" | "manual" | "agent" | "test";

/**
 * What started a run. A test is an owner's or admin's certification run;
 * the scheduler writes `schedule`; a person's run carries `user:<id>`; any
 * other recorded starter is an agent or an app.
 */
function skillRunTriggerSql(db: DbClient) {
	const skillRuns = coreTable(db, d1SkillRuns);
	return sql<SkillRunTrigger | null>`case
	when ${skillRuns.certification} = ${booleanValue(db, true)} then 'test'
	when ${skillRuns.createdBy} = 'schedule' then 'scheduled'
	when ${likeText(db, skillRuns.createdBy, "user:%")} then 'manual'
	when ${skillRuns.createdBy} is null or ${skillRuns.createdBy} = 'unknown' then null
	else 'agent'
end`;
}

function skillRunSummarySelect(db: DbClient) {
	const skillRuns = coreTable(db, d1SkillRuns);
	const text = (path: string[]) =>
		sql<
			string | null
		>`CASE WHEN jsonb_typeof(${jsonRead(db, skillRuns.result, path, "json")}) = 'string' THEN ${jsonRead(db, skillRuns.result, path)} END`;
	return {
		id: skillRuns.id,
		organizationId: skillRuns.organizationId,
		skillId: skillRuns.skillId,
		tediId: skillRuns.tediId,
		workflowInstanceId: skillRuns.workflowInstanceId,
		runtimeEnvironment: skillRuns.runtimeEnvironment,
		lastReconciledAt: skillRuns.lastReconciledAt,
		executionEpoch: skillRuns.executionEpoch,
		restartRequestedAt: skillRuns.restartRequestedAt,
		workflowRetiredAt: skillRuns.workflowRetiredAt,
		status: skillRuns.status,
		params: skillRuns.params,
		capabilityManifest: skillRuns.capabilityManifest,
		skillSlug: skillRuns.skillSlug,
		skillRevision: skillRuns.skillRevision,
		startedAt: skillRuns.startedAt,
		completedAt: skillRuns.completedAt,
		pausedAt: skillRuns.pausedAt,
		createdBy: skillRuns.createdBy,
		hasResult:
			sql<number>`case when ${skillRuns.result} is not null then 1 else 0 end`.as(
				"has_result",
			),
		hasError:
			sql<number>`case when ${skillRuns.error} is not null then 1 else 0 end`.as(
				"has_error",
			),
		outcome: (coreStore(db) === "postgres"
			? sql<
					SkillRunSummaryRow["outcome"]
				>`CASE WHEN ${text(["status"])} IN ('delivered', 'progressed', 'blocked', 'no_action') THEN ${text(["status"])} END`
			: sql<SkillRunSummaryRow["outcome"]>`case
		when json_type(${skillRuns.result}, '$.status') = 'text'
			and json_extract(${skillRuns.result}, '$.status') in (
				'delivered', 'progressed', 'blocked', 'no_action'
			)
		then json_extract(${skillRuns.result}, '$.status')
		else null
	end`
		).as("outcome"),
		workItemId: (coreStore(db) === "postgres"
			? text(["workItemId"])
			: sql<string | null>`case
		when json_type(${skillRuns.result}, '$.workItemId') = 'text'
		then json_extract(${skillRuns.result}, '$.workItemId')
		else null
	end`
		).as("work_item_id"),
		trigger: skillRunTriggerSql(db).as("run_trigger"),
		errorPreview: sql<string | null>`substr(${skillRuns.error}, 1, 400)`.as(
			"error_preview",
		),
		resultSummary: (coreStore(db) === "postgres"
			? sql<
					string | null
				>`substr(coalesce(${text(["summary"])}, ${text(["message"])}, ${text(["backgroundOutcome", "summary"])}), 1, 300)`
			: sql<string | null>`substr(case
		when json_type(${skillRuns.result}, '$.summary') = 'text'
		then json_extract(${skillRuns.result}, '$.summary')
		when json_type(${skillRuns.result}, '$.message') = 'text'
		then json_extract(${skillRuns.result}, '$.message')
		when json_type(${skillRuns.result}, '$.backgroundOutcome.summary') = 'text'
		then json_extract(${skillRuns.result}, '$.backgroundOutcome.summary')
		else null
	end, 1, 300)`
		).as("result_summary"),
	};
}

function skillRunSummaryProjection(db: DbClient, metadataOnly?: boolean) {
	const select = skillRunSummarySelect(db);
	return metadataOnly
		? {
				...select,
				params: sql<SkillRunSummaryRow["params"]>`null`.as("params"),
				capabilityManifest: sql<
					SkillRunSummaryRow["capabilityManifest"]
				>`null`.as("capability_manifest"),
			}
		: select;
}

/** Filters every run list shares: status, tag, starter, revision, age. */
interface SkillRunListFilters {
	status?: SkillRunStatus;
	matchPreviousEpochs?: boolean;
	/** Filter runs to skills carrying this exact JSON-array tag. */
	skillTag?: string;
	trigger?: SkillRunTrigger;
	skillRevision?: number;
	/** ISO time; only runs started at or after it. */
	startedAfter?: string;
}

function skillRunTimestamp(db: DbClient, value: SQL) {
	return coreStore(db) === "postgres"
		? sql`CASE WHEN pg_input_is_valid(${value}, 'timestamp with time zone') THEN date_trunc('second', CASE WHEN ${value} ~ '(Z|z|[+-][0-9]{2}:?[0-9]{2})$' THEN ${value}::timestamptz ELSE ${value}::timestamp AT TIME ZONE 'UTC' END) END`
		: sql`datetime(${value})`;
}

function skillRunFilterConditions(
	db: DbClient,
	options?: SkillRunListFilters,
): SQL[] {
	const skillRuns = coreTable(db, d1SkillRuns);
	const conditions: SQL[] = [];
	if (options?.status) {
		const status = options.status;
		const current = eq(skillRuns.status, status);
		if (
			options.matchPreviousEpochs &&
			(status === "failed" || status === "completed")
		) {
			const artifacts = coreTable(db, d1SkillRunArtifacts);
			const body = artifacts.contentInline;
			const receiptStatus =
				coreStore(db) === "postgres"
					? sql`CASE WHEN ${body} IS JSON THEN ${jsonRead(db, sql`(${body})::jsonb`, ["status"])} END`
					: sql`CASE WHEN json_valid(${body}) THEN ${jsonRead(db, body, ["status"])} END`;
			const currentEpoch = sql`'epochs/' || ${skillRuns.executionEpoch} || '/%'`;
			const previous = db
				.select({ id: artifacts.id })
				.from(artifacts)
				.where(
					and(
						eq(artifacts.runId, skillRuns.id),
						eq(artifacts.outcome, "success"),
						sql`${artifacts.path} NOT LIKE ${currentEpoch}`,
						sql`${artifacts.path} NOT LIKE 'epochs/%/%/%'`,
						or(
							likeText(db, artifacts.path, `epochs/%/${status}.json`),
							and(
								likeText(db, artifacts.path, "epochs/%/history.json"),
								sql`${receiptStatus} = ${status}`,
							),
						),
					),
				);
			conditions.push(
				or(current, and(gt(skillRuns.executionEpoch, 0), exists(previous)))!,
			);
		} else {
			conditions.push(current);
		}
	}
	if (options?.skillTag)
		conditions.push(skillTagCondition(db, options.skillTag));
	if (options?.trigger)
		conditions.push(sql`${skillRunTriggerSql(db)} = ${options.trigger}`);
	if (options?.skillRevision != null)
		conditions.push(eq(skillRuns.skillRevision, options.skillRevision));
	// started_at holds both `YYYY-MM-DD HH:MM:SS` and ISO text; datetime()
	// reads both as UTC.
	if (options?.startedAfter)
		conditions.push(
			sql`${skillRunTimestamp(db, sql`${skillRuns.startedAt}`)} >= ${skillRunTimestamp(db, sql`${options.startedAfter}`)}`,
		);
	return conditions;
}

function skillTagCondition(db: DbClient, skillTag: string) {
	const skillEntries = coreTable(db, d1SkillEntries);
	const skillRuns = coreTable(db, d1SkillRuns);
	const tags =
		coreStore(db) === "postgres"
			? sql`jsonb_array_elements_text(coalesce(${skillEntries.tags}, '[]'::jsonb))`
			: sql`json_each(coalesce(${skillEntries.tags}, '[]'))`;
	return sql`exists (
		select 1
		from ${skillEntries}, ${tags}
		where ${skillEntries.id} = ${skillRuns.skillId}
			and ${skillEntries.organizationId} = ${skillRuns.organizationId}
			and value = ${skillTag}
	)`;
}

export async function listSkillRunsForTedi(
	db: DbClient,
	organizationId: string,
	tediId: string,
	runtimeEnvironment: SkillRunRuntimeEnvironment,
	options?: ListSkillRunsForTediOptions,
): Promise<SkillRunSummaryRow[]> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const conditions = [
		eq(skillRuns.organizationId, organizationId),
		eq(skillRuns.tediId, tediId),
		skillRunEnvironmentCondition(db, runtimeEnvironment),
	];
	if (options?.skillId) conditions.push(eq(skillRuns.skillId, options.skillId));
	conditions.push(...skillRunFilterConditions(db, options));

	return db
		.select(skillRunSummaryProjection(db, options?.metadataOnly))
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
	const skillRuns = coreTable(db, d1SkillRuns);
	const conditions = [
		eq(skillRuns.organizationId, organizationId),
		eq(skillRuns.skillId, skillId),
		skillRunEnvironmentCondition(db, runtimeEnvironment),
	];
	conditions.push(...skillRunFilterConditions(db, options));

	return db
		.select(skillRunSummaryProjection(db, options?.metadataOnly))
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
	const skillRuns = coreTable(db, d1SkillRuns);
	const conditions = [
		eq(skillRuns.organizationId, organizationId),
		// In D1, keep the cross-epoch lookup on the organization index.
		options?.matchPreviousEpochs && coreStore(db) === "d1"
			? sql`CAST(${skillRuns.runtimeEnvironment} AS TEXT) = ${runtimeEnvironment}`
			: skillRunEnvironmentCondition(db, runtimeEnvironment),
	];
	conditions.push(...skillRunFilterConditions(db, options));

	return db
		.select(skillRunSummaryProjection(db, options?.metadataOnly))
		.from(skillRuns)
		.where(and(...conditions))
		.orderBy(desc(skillRuns.startedAt), desc(skillRuns.id))
		.limit(boundedRunLimit(options?.limit, 50))
		.offset(Math.max(options?.offset ?? 0, 0));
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
	const skillRuns = coreTable(db, d1SkillRuns);
	const skillEntries = coreTable(db, d1SkillEntries);
	const successfulRun =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)(
					skillRuns,
					"successful_skill_run",
				)
			: sqliteAlias(skillRuns, "successful_skill_run");

	return db
		.select(skillRunSummarySelect(db))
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
				skillRunEnvironmentCondition(db, runtimeEnvironment),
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
 * Return the latest run snapshot for each requested skill in one bounded
 * tenant/environment-scoped read. A global "recent runs" sample is not enough:
 * a busy skill could otherwise hide the only evidence for a quieter one.
 */
export async function listLatestSkillRunsForSkills(
	db: DbClient,
	organizationId: string,
	skillIds: string[],
	runtimeEnvironment: SkillRunRuntimeEnvironment,
): Promise<SkillRunSummaryRow[]> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const ids = [...new Set(skillIds)];
	if (ids.length === 0) return [];
	const ranked = db.$with("latest_skill_runs").as(
		db
			.select({
				...skillRunSummarySelect(db),
				position:
					sql<number>`row_number() OVER (PARTITION BY ${skillRuns.skillId} ORDER BY ${skillRuns.startedAt} DESC, ${skillRuns.id} DESC)`.as(
						"position",
					),
			})
			.from(skillRuns)
			.where(
				and(
					eq(skillRuns.organizationId, organizationId),
					anyIds(db, skillRuns.skillId, ids),
					skillRunEnvironmentCondition(db, runtimeEnvironment),
					sql`${skillRuns.startedAt} IS NOT NULL`,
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
