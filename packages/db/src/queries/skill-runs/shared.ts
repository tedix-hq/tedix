import { eq } from "drizzle-orm";
import * as z from "zod";
import { coreTable } from "../../core-store/client";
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
