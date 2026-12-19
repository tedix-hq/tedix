import {
	and,
	eq,
	gte,
	isNotNull,
	isNull,
	ne,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { skillUsageEvents as schemaSkillUsageEvents } from "../../schema/cognitive";
import { memoryFacts as schemaMemoryFacts } from "../../schema/memory-facts";
import { tediRationaleRecords as schemaTediRationaleRecords } from "../../schema/rationale-records";
import { skillReusePriorEventSql } from "../flywheel/compounding-signals";
import { evidenceReferencesFactsSql } from "../flywheel/evidence-references-facts";
import type { FlywheelAccess } from "../flywheel/learning-curve-episodes";
import {
	buildStrategyMapValidation,
	type StrategyMapValidation,
} from "./daily-series";

const STRATEGY_MAP_DEFAULT_WINDOW_DAYS = 28;
const STRATEGY_MAP_DEFAULT_MAX_LAG_DAYS = 7;

export async function getStrategyMapValidation(
	db: DbQueryClient,
	access: FlywheelAccess,
	options: { windowDays?: number; maxLagDays?: number } = {},
): Promise<StrategyMapValidation> {
	const windowDays = Math.min(
		Math.max(options.windowDays ?? STRATEGY_MAP_DEFAULT_WINDOW_DAYS, 14),
		90,
	);
	const maxLagDays = Math.min(
		Math.max(options.maxLagDays ?? STRATEGY_MAP_DEFAULT_MAX_LAG_DAYS, 1),
		14,
	);
	// Window = the last `windowDays` UTC calendar days, inclusive of today.
	const todayUtc = new Date(
		`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`,
	);
	const since = new Date(
		todayUtc.getTime() - (windowDays - 1) * 24 * 60 * 60 * 1000,
	);
	const sinceIso = since.toISOString();

	const postgres = coreStore(db) === "postgres";
	const memoryFacts = coreTable(db, schemaMemoryFacts);
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	const usage = alias(coreTable(db, schemaSkillUsageEvents), "usage");
	/** UTC calendar day of an ISO timestamp. */
	const day = (value: SQLWrapper) =>
		postgres
			? sql<string>`substr(${value}, 1, 10)`
			: sql<string>`date(${value})`;
	const citesFacts = postgres
		? sql`CAST(${tediRationaleRecords.evidence} AS text) ~* '"(factIds?|fact_ids?|memoryFactIds?|memory_fact_ids?|retrievedFactIds?|retrieved_fact_ids?|retrievedFacts|retrieved_facts|usedFactIds|used_fact_ids|ignoredFactIds|ignored_fact_ids|notUsedFactIds|not_used_fact_ids|failedFactIds|failed_fact_ids)"'`
		: evidenceReferencesFactsSql(db);
	const linkedToolCalls = postgres
		? sql`CASE WHEN jsonb_typeof(${tediRationaleRecords.toolCallRefs}) = 'array' THEN jsonb_array_length(${tediRationaleRecords.toolCallRefs}) ELSE 0 END > 0`
		: sql`${tediRationaleRecords.toolCallRefs} IS NOT NULL AND json_valid(${tediRationaleRecords.toolCallRefs})
							AND json_array_length(${tediRationaleRecords.toolCallRefs}) > 0`;
	const factScope = and(
		eq(memoryFacts.organizationId, access.orgId),
		or(eq(memoryFacts.tediId, access.tediId), isNull(memoryFacts.tediId)),
	);
	const consolidatedAt = sql<string>`COALESCE(${memoryFacts.archivedAt}, ${memoryFacts.validTo})`;
	const factEvents = db
		.select({
			day: day(memoryFacts.createdAt).as("day"),
			created: sql<number>`count(*)`.as("created"),
			consolidated: sql<number>`0`.as("consolidated"),
		})
		.from(memoryFacts)
		.where(and(factScope, gte(memoryFacts.createdAt, sinceIso)))
		.groupBy(day(memoryFacts.createdAt))
		.unionAll(
			db
				.select({
					day: day(consolidatedAt).as("day"),
					created: sql<number>`0`.as("created"),
					consolidated: sql<number>`count(*)`.as("consolidated"),
				})
				.from(memoryFacts)
				.where(and(factScope, gte(consolidatedAt, sinceIso)))
				.groupBy(day(consolidatedAt)),
		)
		.as("fact_events");

	const [
		skillUsageDaily,
		decisionCreatedDaily,
		decisionCompletedDaily,
		factDaily,
	] = await Promise.all([
		db
			.select({
				day: day(usage.createdAt).as("day"),
				total: sql<number>`count(*)`.as("total"),
				reused:
					sql<number>`sum(CASE WHEN ${skillReusePriorEventSql(usage)} THEN 1 ELSE 0 END)`.as(
						"reused",
					),
			})
			.from(usage)
			.where(
				and(
					eq(usage.tediId, access.tediId),
					eq(usage.organizationId, access.orgId),
					gte(usage.createdAt, sinceIso),
				),
			)
			.groupBy(day(usage.createdAt)),
		db
			.select({
				day: day(tediRationaleRecords.createdAt).as("day"),
				decisions: sql<number>`count(*)`.as("decisions"),
				linked:
					sql<number>`sum(CASE WHEN ${tediRationaleRecords.runId} IS NOT NULL
						OR ${tediRationaleRecords.workItemId} IS NOT NULL
						OR (${linkedToolCalls})
						THEN 1 ELSE 0 END)`.as("linked"),
				cited: sql<number>`sum(CASE WHEN ${citesFacts} THEN 1 ELSE 0 END)`.as(
					"cited",
				),
			})
			.from(tediRationaleRecords)
			.where(
				and(
					eq(tediRationaleRecords.tediId, access.tediId),
					eq(tediRationaleRecords.orgId, access.orgId),
					gte(tediRationaleRecords.createdAt, sinceIso),
				),
			)
			.groupBy(day(tediRationaleRecords.createdAt)),
		db
			.select({
				day: day(tediRationaleRecords.completedAt).as("day"),
				completed: sql<number>`count(*)`.as("completed"),
				successes:
					sql<number>`sum(CASE WHEN ${tediRationaleRecords.outcomeStatus} = 'success' THEN 1 ELSE 0 END)`.as(
						"successes",
					),
				partials:
					sql<number>`sum(CASE WHEN ${tediRationaleRecords.outcomeStatus} = 'partial' THEN 1 ELSE 0 END)`.as(
						"partials",
					),
				unverified:
					sql<number>`sum(CASE WHEN ${tediRationaleRecords.outcomeStatus} = 'unverified' THEN 1 ELSE 0 END)`.as(
						"unverified",
					),
			})
			.from(tediRationaleRecords)
			.where(
				and(
					eq(tediRationaleRecords.tediId, access.tediId),
					eq(tediRationaleRecords.orgId, access.orgId),
					ne(tediRationaleRecords.outcomeStatus, "pending"),
					isNotNull(tediRationaleRecords.completedAt),
					gte(tediRationaleRecords.completedAt, sinceIso),
				),
			)
			.groupBy(day(tediRationaleRecords.completedAt)),
		db
			.select({
				day: factEvents.day,
				created: sql<number>`sum(${factEvents.created})`.as("created"),
				consolidated: sql<number>`sum(${factEvents.consolidated})`.as(
					"consolidated",
				),
			})
			.from(factEvents)
			.groupBy(factEvents.day),
	]);

	return buildStrategyMapValidation({
		access,
		windowDays,
		maxLagDays,
		since,
		generatedAt: new Date().toISOString(),
		skillUsageDaily,
		decisionCreatedDaily,
		decisionCompletedDaily,
		factDaily,
	});
}
