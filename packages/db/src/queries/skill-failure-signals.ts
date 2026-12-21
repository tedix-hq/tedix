import { and, desc, eq, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import { skillUsageEvents as d1SkillUsageEvents } from "../schema/cognitive";
import {
	countConsecutiveRecentFailures,
	hasUnrecoveredFailure,
	SKILL_FAILURE_RECOVERY_SUCCESSES,
	SKILL_PROVEN_RECENT_WINDOW,
	type SkillUsageSignals,
} from "./skill-lifecycle-rules";

export {
	countConsecutiveRecentFailures,
	hasUnrecoveredFailure,
	SKILL_FAILURE_RECOVERY_SUCCESSES,
	SKILL_PROVEN_RECENT_WINDOW,
	type SkillUsageSignals,
};

/**
 * A run that failed because the platform refused a tool the skill declared
 * (`WORKFLOW_TOOLS_REFUSED`, raised by the skill runtime's refusal check).
 * Between 22 and 25 Oct a gateway bug refused declared tools; every refusal
 * counted toward demotion, so 13 factories fell to draft and the scheduler
 * turned their schedules off. The failure stays in the ledger, the counters
 * and factory health; it only does not judge the skill's own reliability.
 */
const PLATFORM_REFUSAL_MARKER = "WORKFLOW_TOOLS_REFUSED";

/**
 * Platform failures that say nothing about the skill: the tool-refusal marker
 * above, and the platform database being overloaded or unavailable (on 7 Nov
 * a D1 overload after an account move failed a daily run and the
 * streak turned the skill off). They stay in the ledger and counters.
 */
const PLATFORM_FAILURE_MARKERS = [
	PLATFORM_REFUSAL_MARKER,
	"D1 DB is overloaded",
	"Database temporarily unavailable",
	"D1_ERROR: Network connection lost",
	// The gateway's manifest check could not read the database (11 Nov).
	"Skill manifest authorization is unavailable",
	// Cloudflare API error 10001 on a storage write.
	"We encountered an internal error. Please try again.",
] as const;

export function isPlatformSkillFailure(error: string | null | undefined) {
	return (
		!!error && PLATFORM_FAILURE_MARKERS.some((marker) => error.includes(marker))
	);
}

/** Read the promotion signals for a skill from the canonical usage ledger. */
export async function loadSkillUsageSignals(
	db: DbClient,
	organizationId: string,
	skillId: string,
): Promise<SkillUsageSignals> {
	const skillUsageEvents = coreTable(db, d1SkillUsageEvents);
	const scope = and(
		eq(skillUsageEvents.organizationId, organizationId),
		eq(skillUsageEvents.skillId, skillId),
	);
	const [successRows, recentRows] = await Promise.all([
		db
			.select({ count: sql<number>`count(*)` })
			.from(skillUsageEvents)
			.where(
				and(
					scope,
					eq(skillUsageEvents.outcome, "success"),
					eq(skillUsageEvents.source, "workflow_run"),
				),
			),
		db
			.select({
				outcome: skillUsageEvents.outcome,
				source: skillUsageEvents.source,
				error: skillUsageEvents.error,
			})
			.from(skillUsageEvents)
			.where(
				and(
					scope,
					or(
						eq(skillUsageEvents.outcome, "failure"),
						eq(skillUsageEvents.source, "workflow_run"),
					),
				),
			)
			// rowid tiebreak keeps same-millisecond events in insert order on D1;
			// Postgres has no insertion order for this table, so ties break by id.
			.orderBy(
				desc(skillUsageEvents.createdAt),
				coreStore(db) === "postgres"
					? desc(skillUsageEvents.id)
					: sql`rowid DESC`,
			)
			.limit(SKILL_PROVEN_RECENT_WINDOW),
	]);
	return {
		verifiedSuccessCount: Number(successRows[0]?.count ?? 0),
		// Unverified successes cannot recover a failure or reset a demotion
		// streak. Keep every failure except a platform failure, but only
		// canonical workflow successes.
		recentOutcomes: recentRows
			.filter((row) =>
				row.outcome === "failure"
					? !isPlatformSkillFailure(row.error)
					: row.source === "workflow_run",
			)
			.map((row) => row.outcome),
	};
}
