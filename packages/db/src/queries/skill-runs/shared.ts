import { eq, type SQL, sql } from "drizzle-orm";
import * as z from "zod";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbClient } from "../../client";
import {
	SKILL_RUN_STATUSES,
	skillRuns as d1SkillRuns,
} from "../../schema/cognitive";

export const SkillRunStatusSchema = z.enum(SKILL_RUN_STATUSES);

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
		? sql`CASE WHEN pg_input_is_valid(${value}, 'timestamp with time zone') THEN date_trunc('second', CASE WHEN ${value} ~ '(Z|z|[+-][0-9]{2}:?[0-9]{2})$' THEN ${value}::timestamptz ELSE ${value}::timestamp AT TIME ZONE 'UTC' END) END`
		: sql`datetime(${value})`;
}
