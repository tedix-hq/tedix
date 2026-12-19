import {
	and,
	desc,
	eq,
	gte,
	inArray,
	isNotNull,
	ne,
	or,
	type SQL,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import { alias, QueryBuilder } from "drizzle-orm/sqlite-core";
import { coreStore, jsonRead } from "../../core-store/dialect";
import { tediRationaleRecords } from "../../schema/rationale-records";
import { tediRuntimeEvents } from "../../schema/runtime-event-ledgers";

export interface FlywheelAccess {
	tediId: string;
	orgId: string;
}

export type LearningCurveCohort = "organic" | "operator" | "scheduled_dogfood";

/**
 * Shared raw-episodes selection for every learning-curve-derived surface.
 *
 * Emits one row per completed, execution-linked rationale episode with the
 * canonical learning-curve task identity (`taskType`: explicit
 * `evidence.taskType`, then `skill:{slug}` from `evidence.skillSlug`, then
 * rationale category) plus mechanical cost columns (`durationMs`, `steps`,
 * `tokenCost`, `workItemLinked`). Consumers wrap it as a CTE:
 * `db.$with("raw_episodes").as(learningCurveRawEpisodes(access, since, db))`.
 * Reference-class forecasting (queries/reference-class.ts) reuses this
 * fragment so the outside view is computed over the exact same episode
 * population as the learning curves — never a parallel SQL definition.
 */
export function learningCurveRawEpisodes(
	access: FlywheelAccess,
	since: string,
	db: object,
) {
	const postgres = coreStore(db) === "postgres";
	const records = tediRationaleRecords;
	// Postgres holds these as jsonb: always valid when present.
	const validJson = (column: SQLWrapper) =>
		postgres ? sql`(${column} IS NOT NULL)` : sql`json_valid(${column})`;
	const arrayLength = (column: SQLWrapper) =>
		postgres
			? sql`(CASE WHEN jsonb_typeof(${column}) = 'array' THEN jsonb_array_length(${column}) ELSE 0 END)`
			: sql`json_array_length(${column})`;
	const evidenceText = (key: string) =>
		sql`(${jsonRead(db, records.evidence, [key])})`;
	const elapsedMs = (end: SQLWrapper, start: SQLWrapper) =>
		postgres
			? sql`GREATEST(0, round(extract(epoch FROM ((${end})::timestamptz - (${start})::timestamptz)) * 1000)::bigint)`
			: sql`max(0, CAST(round((julianday(${end}) - julianday(${start})) * 86400000) AS INTEGER))`;
	const runtime = alias(tediRuntimeEvents, "runtime");
	const qb = new QueryBuilder();
	const runtimeOfRecord = (kind: SQL | undefined) =>
		and(
			eq(runtime.tediId, access.tediId),
			eq(runtime.organizationId, access.orgId),
			eq(runtime.runId, records.runId),
			kind,
		);
	const runStartedAt = qb
		.select({ at: sql<string | null>`min(${runtime.createdAt})`.as("at") })
		.from(runtime)
		.where(runtimeOfRecord(eq(runtime.kind, "run.started")));
	const runEndedAt = qb
		.select({ at: sql<string | null>`max(${runtime.createdAt})`.as("at") })
		.from(runtime)
		.where(
			runtimeOfRecord(
				inArray(runtime.kind, ["run.completed", "run.failed", "run.canceled"]),
			),
		);
	const runToolEvents = qb
		.select({ cnt: sql<number>`count(*)`.as("cnt") })
		.from(runtime)
		.where(
			runtimeOfRecord(inArray(runtime.kind, ["tool.completed", "tool.failed"])),
		);
	// run.completed carries the scalar total as payload.tokensUsed (body parity
	// with the kernel; see ledger-mirror.ts). The usage object has only
	// input/output/cache token fields — no totalTokens — so the old
	// '$.usage.totalTokens' read was structurally always NULL, leaving
	// averageTokenCost dark. Read the correct sibling field.
	const runTokensUsed = qb
		.select({
			tokens: (postgres
				? sql<number>`CAST(${jsonRead(db!, runtime.payload, ["tokensUsed"], "number")} AS double precision)`
				: sql<number>`CAST(json_extract(${runtime.payload}, '$.tokensUsed') AS REAL)`
			).as("tokens"),
		})
		.from(runtime)
		.where(
			runtimeOfRecord(
				and(eq(runtime.kind, "run.completed"), validJson(runtime.payload)),
			),
		)
		.orderBy(desc(runtime.createdAt))
		.limit(1);
	const linkedToolCalls = sql`(${records.toolCallRefs} IS NOT NULL AND ${validJson(records.toolCallRefs)}
		AND ${arrayLength(records.toolCallRefs)} > 0)`;
	return qb
		.select({
			id: records.id,
			outcomeStatus: records.outcomeStatus,
			cohort: sql<LearningCurveCohort>`CASE
				WHEN ${validJson(records.evidence)} AND (
					${evidenceText("skillSlug")} LIKE 'platform-%-dogfood'
					OR ${evidenceText("taskType")} LIKE 'skill:platform-%-dogfood'
				) THEN 'scheduled_dogfood'
				WHEN ${records.workItemId} IS NOT NULL THEN 'operator'
				ELSE 'organic'
			END`.as("cohort"),
			taskType: sql<string>`COALESCE(
				CASE WHEN ${validJson(records.evidence)}
					THEN ${evidenceText("taskType")} END,
				CASE WHEN ${validJson(records.evidence)} AND ${evidenceText("skillSlug")} IS NOT NULL
					THEN 'skill:' || ${evidenceText("skillSlug")} END,
				${records.category}
			)`.as("taskType"),
			createdAt: records.createdAt,
			durationMs: sql<number | null>`CASE
				WHEN ${records.runId} IS NOT NULL
					AND ${runStartedAt} IS NOT NULL
					AND ${runEndedAt} IS NOT NULL
				THEN ${elapsedMs(runEndedAt, runStartedAt)}
				WHEN ${records.completedAt} IS NOT NULL
					THEN ${elapsedMs(records.completedAt, records.createdAt)}
				ELSE NULL
			END`.as("durationMs"),
			steps: sql<number>`CASE
				WHEN ${records.toolCallRefs} IS NOT NULL AND ${validJson(records.toolCallRefs)}
					THEN ${arrayLength(records.toolCallRefs)}
				WHEN ${records.runId} IS NOT NULL THEN ${runToolEvents}
				ELSE 0 END`.as("steps"),
			tokenCost: sql<
				number | null
			>`CASE WHEN ${records.runId} IS NOT NULL THEN ${runTokensUsed} END`.as(
				"tokenCost",
			),
			workItemLinked:
				sql<number>`CASE WHEN ${records.workItemId} IS NOT NULL THEN 1 ELSE 0 END`.as(
					"workItemLinked",
				),
		})
		.from(records)
		.where(
			and(
				eq(records.tediId, access.tediId),
				eq(records.orgId, access.orgId),
				gte(records.createdAt, since),
				ne(records.outcomeStatus, "pending"),
				or(
					isNotNull(records.runId),
					isNotNull(records.workItemId),
					linkedToolCalls,
				),
				or(ne(records.outcomeStatus, "success"), isNotNull(records.proofRef)),
			),
		);
}
