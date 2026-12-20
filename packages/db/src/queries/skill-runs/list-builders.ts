import { and, eq, exists, gt, or, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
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
import type { SkillRunSummaryRow, SkillRunTrigger } from "./list";
import { skillRunTimestamp } from "./shared";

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

export function skillRunSummarySelect(db: DbClient) {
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

export function skillRunSummaryProjection(
	db: DbClient,
	metadataOnly?: boolean,
) {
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
export interface SkillRunListFilters {
	status?: SkillRunStatus;
	matchPreviousEpochs?: boolean;
	/** Filter runs to skills carrying this exact JSON-array tag. */
	skillTag?: string;
	trigger?: SkillRunTrigger;
	skillRevision?: number;
	/** ISO time; only runs started at or after it. */
	startedAfter?: string;
}

export function skillRunFilterConditions(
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
