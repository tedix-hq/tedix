import { eq, type SQL, sql } from "drizzle-orm";
import * as z from "zod";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbClient } from "../../client";
import { skillRuns } from "../../schema-pg/core";
import {
	SKILL_RUN_STATUSES,
	skillRuns as d1SkillRuns,
} from "../../schema/cognitive";

export const SkillRunStatusSchema = z.enum(SKILL_RUN_STATUSES);

const normalizedError = sql`translate(${skillRuns.error}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')`;
export const skillRunAdmissionError = sql`(
	${normalizedError} LIKE 'workflow_admission_pending:%' ESCAPE ''
	OR ${normalizedError} LIKE 'workflow_admission_create_failed:%' ESCAPE ''
)`;

// Explicit qualifiers survive Drizzle's single-table projection normalization.
export const pinnedWorkflowSource = sql<
	string | null
>`coalesce("skill_runs"."workflow_source", (
	select "source"."workflow_source" from "skill_workflow_sources" as "source"
	where "source"."skill_id" = "skill_runs"."skill_id"
	and "source"."sha256" = "skill_runs"."workflow_source_hash"
))`;

export type SkillRunRuntimeEnvironment =
	| "development"
	| "staging"
	| "production";

export function skillRunEnvironmentCondition(
	db: DbClient,
	runtimeEnvironment: SkillRunRuntimeEnvironment,
) {
	const skillRuns = coreTable(db, d1SkillRuns);
	return eq(skillRuns.runtimeEnvironment, runtimeEnvironment);
}

export function boundedRunLimit(
	limit: number | undefined,
	fallback: number,
): number {
	return Math.min(Math.max(limit ?? fallback, 1), 200);
}

export function skillRunTimestamp(db: DbClient, value: SQL) {
	return coreStore(db) === "postgres"
		? postgresSkillRunTimestamp(value)
		: sql`datetime(${value})`;
}

export function postgresSkillRunTimestamp(value: SQL) {
	return sql`CASE WHEN pg_input_is_valid(${value}, 'timestamp with time zone') THEN date_trunc('second', CASE WHEN ${value} ~ '(Z|z|[+-][0-9]{2}:?[0-9]{2})$' THEN ${value}::timestamptz ELSE ${value}::timestamp AT TIME ZONE 'UTC' END) END`;
}
