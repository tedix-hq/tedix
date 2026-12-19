import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { coreTable } from "../../core-store/client";
import {
	booleanValue,
	coreStore,
	jsonParameter,
} from "../../core-store/dialect";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import { platformCronExecutions as d1Executions } from "../../schema/platform-cron-executions";
import { jsonRows, rowField } from "./json-rows";
import type {
	PlatformCronExecutionFinish,
	PlatformCronExecutionStart,
	PlatformCronExecutionSummary,
} from "./types";
import { cronWrites } from "./write-context";

// Leave a generous margin for slow cron jobs before treating a lost finish as abandoned.
const PLATFORM_CRON_RUNNING_ABANDONED_HOURS = 6;

export function buildPlatformCronExecutionFinishStatement(
	db: DbQueryClient,
	receipts: PlatformCronExecutionFinish[],
) {
	const platformCronExecutions = coreTable(db, d1Executions);
	return db
		.insert(platformCronExecutions)
		.select(
			db
				.select({
					id: sql<string>`${rowField(db, "id")}`.as("id"),
					scheduleId: sql<string>`${rowField(db, "scheduleId")}`.as(
						"schedule_id",
					),
					cron: sql<string>`${rowField(db, "cron")}`.as("cron"),
					scheduledAt: sql<string>`${rowField(db, "scheduledAt")}`.as(
						"scheduled_at",
					),
					startedAt: sql<string>`${rowField(db, "startedAt")}`.as("started_at"),
					finishedAt: sql<string>`${rowField(db, "finishedAt")}`.as(
						"finished_at",
					),
					status: sql<"success" | "failure">`${rowField(db, "status")}`.as(
						"status",
					),
					durationMs: sql<number>`${rowField(db, "durationMs", "number")}`.as(
						"duration_ms",
					),
					affectedRowCounts: sql<
						Record<string, number>
					>`${rowField(db, "affectedRowCounts", "json")}`.as(
						"affected_row_counts",
					),
					error: sql<string | null>`${rowField(db, "error")}`.as("error"),
				})
				.from(jsonRows(db, receipts))
				.where(booleanValue(db, true)),
		)
		.onConflictDoUpdate({
			target: [
				platformCronExecutions.scheduleId,
				platformCronExecutions.scheduledAt,
			],
			set: {
				status: sql`excluded.status`,
				finishedAt: sql`excluded.finished_at`,
				durationMs: sql`excluded.duration_ms`,
				affectedRowCounts: sql`excluded.affected_row_counts`,
				error: sql`excluded.error`,
			},
			setWhere: eq(platformCronExecutions.status, "running"),
		});
}

/** Latest receipt per requested schedule, plus an indexed 24-hour window. */
export async function listPlatformCronExecutionSummaries(
	db: DbQueryClient,
	scheduleIds: readonly string[],
	now = new Date(),
): Promise<PlatformCronExecutionSummary[]> {
	const platformCronExecutions = coreTable(db, d1Executions);
	const alias =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)
			: sqliteAlias;
	const since = new Date(now.getTime() - 86_400_000).toISOString();
	const requested = db
		.$with("requested")
		.as(
			db
				.selectDistinct({ scheduleId: sql<string>`value`.as("schedule_id") })
				.from(
					coreStore(db) === "postgres"
						? sql`jsonb_array_elements_text(${jsonParameter(db, scheduleIds)})`
						: jsonRows(db, scheduleIds),
				),
		);
	const r = alias(platformCronExecutions, "r");
	// Drive the time range from the catalog so retained history is never scanned.
	const recent = db.$with("recent").as(
		db
			.select({
				scheduleId: sql<string>`${r.scheduleId}`.as("recent_schedule_id"),
				runningCount:
					sql<number>`sum(case when ${r.status} = 'running' then 1 else 0 end)`.as(
						"running_count",
					),
				successCount:
					sql<number>`sum(case when ${r.status} = 'success' then 1 else 0 end)`.as(
						"success_count",
					),
				failureCount:
					sql<number>`sum(case when ${r.status} = 'failure' then 1 else 0 end)`.as(
						"failure_count",
					),
				lastSuccessAt: sql<
					string | null
				>`max(case when ${r.status} = 'success' then ${r.finishedAt} end)`.as(
					"last_success_at",
				),
				lastFailureAt: sql<
					string | null
				>`max(case when ${r.status} = 'failure' then ${r.finishedAt} end)`.as(
					"last_failure_at",
				),
			})
			.from(requested)
			.crossJoin(r)
			.where(
				and(
					eq(r.scheduleId, requested.scheduleId),
					gte(r.scheduledAt, since),
					lte(r.scheduledAt, now.toISOString()),
				),
			)
			.groupBy(r.scheduleId),
	);
	const p = alias(platformCronExecutions, "p");
	const latestReceipt = alias(platformCronExecutions, "latest_receipt");
	const rows = await db
		.with(requested, recent)
		.select({
			scheduleId: p.scheduleId,
			latestId: p.id,
			latestStatus: p.status,
			latestScheduledAt: p.scheduledAt,
			latestStartedAt: p.startedAt,
			latestFinishedAt: p.finishedAt,
			latestDurationMs: p.durationMs,
			latestAffectedRowCounts: p.affectedRowCounts,
			latestError: p.error,
			lastSuccessAt: recent.lastSuccessAt,
			lastFailureAt: recent.lastFailureAt,
			runningCount: sql<number>`coalesce(${recent.runningCount}, 0)`.mapWith(
				Number,
			),
			successCount: sql<number>`coalesce(${recent.successCount}, 0)`.mapWith(
				Number,
			),
			failureCount: sql<number>`coalesce(${recent.failureCount}, 0)`.mapWith(
				Number,
			),
		})
		.from(requested)
		.innerJoin(
			p,
			eq(
				p.id,
				db
					.select({ id: latestReceipt.id })
					.from(latestReceipt)
					.where(eq(latestReceipt.scheduleId, requested.scheduleId))
					.orderBy(desc(latestReceipt.scheduledAt))
					.limit(1),
			),
		)
		.leftJoin(recent, eq(recent.scheduleId, requested.scheduleId))
		.orderBy(requested.scheduleId);

	return rows.map(({ runningCount, successCount, failureCount, ...row }) => ({
		...row,
		countsLast24h: {
			running: runningCount,
			success: successCount,
			failure: failureCount,
		},
	}));
}

/**
 * Open one deterministic fire receipt. A duplicate delivery never resets a
 * terminal receipt to running or creates a second row.
 */
export async function recordPlatformCronExecutionStart(
	db: DbClient,
	stamp: PlatformCronExecutionStart,
): Promise<boolean> {
	const platformCronExecutions = coreTable(db, d1Executions);
	const result = await db
		.insert(platformCronExecutions)
		.values({ ...stamp, status: "running", affectedRowCounts: {} })
		.onConflictDoNothing({
			target: [
				platformCronExecutions.scheduleId,
				platformCronExecutions.scheduledAt,
			],
		})
		.returning({ id: platformCronExecutions.id });
	return result.length === 1;
}

/**
 * Seal a running receipt, or create a terminal receipt if the start write was
 * lost. A duplicate delivery cannot rewrite an already-terminal outcome.
 */
export async function recordPlatformCronExecutionFinish(
	db: DbClient,
	stamp: PlatformCronExecutionFinish,
): Promise<void> {
	const writes = cronWrites.getStore();
	if (writes) {
		// Postgres cannot target one row twice in an INSERT; keep the first finish.
		if (
			!writes.receipts.some(
				(row) =>
					row.scheduleId === stamp.scheduleId &&
					row.scheduledAt === stamp.scheduledAt,
			)
		)
			writes.receipts.push(stamp);
		return;
	}

	const platformCronExecutions = coreTable(db, d1Executions);
	await db
		.insert(platformCronExecutions)
		.values(stamp)
		.onConflictDoUpdate({
			target: [
				platformCronExecutions.scheduleId,
				platformCronExecutions.scheduledAt,
			],
			set: {
				status: stamp.status,
				finishedAt: stamp.finishedAt,
				durationMs: stamp.durationMs,
				affectedRowCounts: stamp.affectedRowCounts,
				error: stamp.error ?? null,
			},
			setWhere: eq(platformCronExecutions.status, "running"),
		});
}

/** Recover lost finish writes before retention; elapsed wall time is not job duration. */
export async function terminalizeAbandonedPlatformCronExecutions(
	db: DbClient,
	now: string,
	batchSize = 5_000,
	maxBatches = 10,
): Promise<number> {
	const platformCronExecutions = coreTable(db, d1Executions);
	const startedBefore = new Date(
		Date.parse(now) - PLATFORM_CRON_RUNNING_ABANDONED_HOURS * 3_600_000,
	).toISOString();
	let terminalized = 0;
	for (let i = 0; i < maxBatches; i++) {
		const result = await db
			.update(platformCronExecutions)
			.set({
				status: "failure",
				finishedAt: now,
				durationMs: null,
				error: "Cron receipt abandoned: no finish recorded within six hours",
			})
			.where(sql`${platformCronExecutions.status} = 'running'
				and ${platformCronExecutions.id} in (
					select ${platformCronExecutions.id}
					from ${platformCronExecutions}
					where ${platformCronExecutions.status} = 'running'
						and ${platformCronExecutions.startedAt} < ${startedBefore}
					order by ${platformCronExecutions.startedAt}, ${platformCronExecutions.id}
					limit ${batchSize}
				)`)
			.returning({ id: platformCronExecutions.id });
		const rows = result.length;
		terminalized += rows;
		if (rows < batchSize) break;
	}
	return terminalized;
}
