import {
	and,
	eq,
	exists,
	gt,
	or,
	type SQL,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	skillEntries,
	skillRunArtifacts as artifacts,
	skillRuns,
} from "../../schema-pg/tables/skills";
import type { SkillRunSummaryRow, SkillRunTrigger } from "./list";
import { certificationPassed } from "../skill-eval-gates";
import { skillRunTimestamp } from "./shared";
import { pgTextArray } from "../../core-store/pg-sql";

function asciiLower(column: SQLWrapper) {
	return sql`translate(${column}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')`;
}

/**
 * What started a run. A test is an owner's or admin's certification run;
 * the scheduler writes `schedule`; a person's run carries `user:<id>`; any
 * other recorded starter is an agent or an app.
 */
function skillRunTriggerSql() {
	return sql<SkillRunTrigger | null>`case
	when ${skillRuns.certification} then 'test'
	when ${skillRuns.createdBy} = 'schedule' then 'scheduled'
	when ${asciiLower(skillRuns.createdBy)} LIKE 'user:%' ESCAPE '' then 'manual'
	when ${skillRuns.createdBy} is null or ${skillRuns.createdBy} = 'unknown' then null
	else 'agent'
end`;
}

export function skillRunSummarySelect() {
	const text = (path: string[]) => {
		const key = pgTextArray(path);
		return sql<
			string | null
		>`CASE WHEN jsonb_typeof(${skillRuns.result} #> ${key}::text[]) = 'string' THEN ${skillRuns.result} #>> ${key}::text[] END`;
	};
	const outcome = text(["status"]);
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
		outcome: sql<
			SkillRunSummaryRow["outcome"]
		>`CASE WHEN ${outcome} IN ('delivered', 'progressed', 'blocked', 'no_action') THEN ${outcome} END`.as(
			"outcome",
		),
		workItemId: text(["workItemId"]).as("work_item_id"),
		trigger: skillRunTriggerSql().as("run_trigger"),
		errorPreview: sql<string | null>`substr(${skillRuns.error}, 1, 400)`.as(
			"error_preview",
		),
		resultSummary: sql<
			string | null
		>`substr(coalesce(${text(["summary"])}, ${text(["message"])}, ${text(["backgroundOutcome", "summary"])}), 1, 300)`.as(
			"result_summary",
		),
		testPassed: sql<
			boolean | null
		>`case when ${skillRuns.status} = 'completed' then coalesce(${certificationPassed()}, false) end`.as(
			"test_passed",
		),
	};
}

export function skillRunSummaryProjection(metadataOnly?: boolean) {
	const select = skillRunSummarySelect();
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
	status?: SkillRunSummaryRow["status"];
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
	const conditions: SQL[] = [];
	if (options?.status) {
		const status = options.status;
		const current = eq(skillRuns.status, status);
		if (
			options.matchPreviousEpochs &&
			(status === "failed" || status === "completed")
		) {
			const body = artifacts.contentInline;
			const receiptStatus = sql`CASE WHEN ${body} IS JSON THEN (${body})::jsonb ->> 'status' END`;
			const path = asciiLower(artifacts.path);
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
							sql`${path} LIKE ${`epochs/%/${status}.json`} ESCAPE ''`,
							and(
								sql`${path} LIKE 'epochs/%/history.json' ESCAPE ''`,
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
	if (options?.skillTag) conditions.push(skillTagCondition(options.skillTag));
	if (options?.trigger)
		conditions.push(sql`${skillRunTriggerSql()} = ${options.trigger}`);
	if (options?.skillRevision != null)
		conditions.push(eq(skillRuns.skillRevision, options.skillRevision));
	// started_at holds both `YYYY-MM-DD HH:MM:SS` and ISO text.
	if (options?.startedAfter)
		conditions.push(
			sql`${skillRunTimestamp(sql`${skillRuns.startedAt}`)} >= ${skillRunTimestamp(sql`${options.startedAfter}`)}`,
		);
	return conditions;
}

function skillTagCondition(skillTag: string) {
	return sql`exists (
		select 1
		from ${skillEntries}, jsonb_array_elements_text(coalesce(${skillEntries.tags}, '[]'::jsonb))
		where ${skillEntries.id} = ${skillRuns.skillId}
			and ${skillEntries.organizationId} = ${skillRuns.organizationId}
			and value = ${skillTag}
	)`;
}
