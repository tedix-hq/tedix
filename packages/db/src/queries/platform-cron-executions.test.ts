import { eq } from "drizzle-orm";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import type { DbClient } from "../client";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	advancePlatformCronCheckpoint,
	getPlatformCronCheckpoint,
	putPlatformCronCheckpoint,
} from "./platform-cron-executions/checkpoints";
import {
	listPlatformCronExecutionSummaries,
	recordPlatformCronExecutionFinish,
	recordPlatformCronExecutionStart,
	terminalizeAbandonedPlatformCronExecutions,
} from "./platform-cron-executions/executions";
import { withPlatformCronWriteBatch } from "./platform-cron-executions/write-batch";
import {
	platformCronCheckpoints,
	platformCronExecutions,
} from "../schema-pg/tables/platform";

const start = {
	id: "receipt",
	scheduleId: "direct",
	cron: "*/2 * * * *",
	scheduledAt: "2026-08-09T01:40:00.000Z",
	startedAt: "2026-08-09T01:40:01.000Z",
};
const finish = {
	...start,
	finishedAt: "2026-08-09T01:40:02.000Z",
	status: "success" as const,
	durationMs: 1_000,
	affectedRowCounts: { expired: 3 },
};
const summaryTime = new Date("2026-08-09T02:00:00.000Z");

it("reads the latest receipt and excludes old failures from daily counts", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO platform_cron_executions (id, schedule_id, cron, scheduled_at, started_at, status)
		SELECT 'old-' || n, 'billing', '* * * * *',
			to_char(timestamp '2026-01-01' + n * interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
			'2026-01-01', 'failure'
		FROM generate_series(1, 10000) AS history(n);
	`);
	await db.insert(platformCronExecutions).values([
		{
			...finish,
			id: "failed-first",
			scheduleId: "billing",
			scheduledAt: "2026-08-09T01:00:00.000Z",
			finishedAt: "2026-08-09T01:00:02.000Z",
			status: "failure",
		},
		{ ...finish, scheduleId: "billing" },
		{
			...finish,
			id: "stale",
			scheduleId: "weekly",
			scheduledAt: "2026-08-01T00:00:00.000Z",
			finishedAt: "2026-08-01T00:00:02.000Z",
		},
	]);

	const scheduleIds = ["billing", "weekly", "missing", "billing"];
	await expect(
		listPlatformCronExecutionSummaries(db, scheduleIds, summaryTime),
	).resolves.toEqual([
		expect.objectContaining({
			scheduleId: "billing",
			latestStatus: "success",
			lastSuccessAt: finish.finishedAt,
			lastFailureAt: "2026-08-09T01:00:02.000Z",
			countsLast24h: { running: 0, success: 1, failure: 1 },
		}),
		expect.objectContaining({
			scheduleId: "weekly",
			latestId: "stale",
			lastSuccessAt: null,
			countsLast24h: { running: 0, success: 0, failure: 0 },
		}),
	]);
});

describe("migrated cron", () => {
	let db: DbClient;
	let close: (() => Promise<void>) | undefined;
	beforeAll(async () => {
		({ db, close } = await createMigratedPostgres());
	}, 30_000);
	afterAll(async () => {
		await close?.();
	});

	it("deduplicates starts and preserves the first finish", async () => {
		const replay = { ...start, id: "replay" };
		await expect(recordPlatformCronExecutionStart(db, start)).resolves.toBe(
			true,
		);
		await expect(recordPlatformCronExecutionStart(db, replay)).resolves.toBe(
			false,
		);
		await recordPlatformCronExecutionFinish(db, finish);
		await recordPlatformCronExecutionFinish(db, {
			...finish,
			id: replay.id,
			status: "failure",
			error: "duplicate delivery",
		});
		expect(
			await db
				.select()
				.from(platformCronExecutions)
				.where(eq(platformCronExecutions.scheduleId, start.scheduleId)),
		).toMatchObject([{ ...finish, error: null }]);
	});

	it("recovers abandoned receipts in bounded batches without touching the cutoff or terminal rows", async () => {
		const receipts = [
			["oldest", "2026-01-01T00:00:00.000Z", "running"],
			["older", "2026-01-02T00:00:00.000Z", "running"],
			["just-before", "2026-08-09T05:59:59.999Z", "running"],
			["cutoff", "2026-08-09T06:00:00.000Z", "running"],
			["succeeded", "2026-01-03T00:00:00.000Z", "success"],
			["failed", "2026-01-04T00:00:00.000Z", "failure"],
		] as const;
		await db.insert(platformCronExecutions).values(
			receipts.map(([id, startedAt, status]) => ({
				id,
				scheduleId: "retention",
				cron: finish.cron,
				scheduledAt: startedAt,
				startedAt,
				status,
			})),
		);
		const read = () =>
			db
				.select()
				.from(platformCronExecutions)
				.where(eq(platformCronExecutions.scheduleId, "retention"))
				.orderBy(platformCronExecutions.startedAt);
		const before = await read();
		const now = "2026-08-09T12:00:00.000Z";
		const recover = () =>
			terminalizeAbandonedPlatformCronExecutions(db, now, 1, 2);
		await expect(recover()).resolves.toBe(2);
		const abandoned = {
			status: "failure",
			finishedAt: now,
			durationMs: null,
			error: "Cron receipt abandoned: no finish recorded within six hours",
		};
		const after = await read();
		expect(after.slice(0, 2)).toMatchObject([
			{ id: "oldest", ...abandoned },
			{ id: "older", ...abandoned },
		]);
		expect(after.slice(2)).toEqual(before.slice(2));
		await expect(recover()).resolves.toBe(1);
		expect(await read()).toEqual(
			after.map((row) =>
				row.id === "just-before" ? { ...row, ...abandoned } : row,
			),
		);
	});

	it("preserves compare-and-set fences and retains the cursor on a null update", async () => {
		const cursor = { changedAt: "now", key: "key", tediId: "tedi" };
		for (const [previous, through, nextCursor] of [
			[null, "first"],
			[null, "stale"],
			["first", "second", cursor],
			["second", "third", null],
		] as const) {
			await advancePlatformCronCheckpoint(db, {
				scheduleId: "cas",
				mode: "cas",
				previous,
				through,
				cursor: nextCursor,
			});
		}
		expect(
			await db
				.select()
				.from(platformCronCheckpoints)
				.where(eq(platformCronCheckpoints.scheduleId, "cas")),
		).toEqual([{ scheduleId: "cas", through: "third", cursor }]);
	});

	const monotonicCases = [
		{ mode: "numeric", initial: "9", ahead: "3000000000", behind: "10" },
		{
			mode: "newer",
			initial: "2026-01-01",
			ahead: "2026-02-01",
			behind: "2026-01-02",
		},
	] as const;
	it.each(monotonicCases)(
		"does not move a $mode checkpoint backward",
		async ({ mode, initial, ahead, behind }) => {
			await putPlatformCronCheckpoint(db, mode, initial);
			for (const through of [ahead, behind]) {
				await advancePlatformCronCheckpoint(db, {
					scheduleId: mode,
					mode,
					through,
				});
			}
			await expect(getPlatformCronCheckpoint(db, mode)).resolves.toBe(ahead);
		},
	);

	const flush = (write: () => Promise<void>) => write();
	it("flushes receipt and checkpoint advances together, once", async () => {
		const receipt = { ...finish, id: "batch", scheduleId: "batch" };
		const batch = vi.spyOn(db, "batch");
		try {
			await putPlatformCronCheckpoint(db, "batch", "a");
			await withPlatformCronWriteBatch(
				db,
				async () => {
					await recordPlatformCronExecutionFinish(db, receipt);
					await recordPlatformCronExecutionFinish(db, {
						...receipt,
						id: "duplicate",
						status: "failure",
					});
					for (const [previous, through] of [
						["a", "b"],
						["b", "c"],
						["stale", "wrong"],
					] as const) {
						await advancePlatformCronCheckpoint(db, {
							scheduleId: "batch",
							mode: "cas",
							previous,
							through,
						});
					}
					for (const { mode, initial, ahead, behind } of monotonicCases) {
						for (const through of [initial, ahead, behind]) {
							await advancePlatformCronCheckpoint(db, {
								scheduleId: `batch-${mode}`,
								mode,
								through,
							});
						}
					}
					await expect(getPlatformCronCheckpoint(db, "batch")).resolves.toBe(
						"a",
					);
				},
				flush,
			);
			expect(batch).toHaveBeenCalledTimes(1);
		} finally {
			batch.mockRestore();
		}
		await expect(getPlatformCronCheckpoint(db, "batch")).resolves.toBe("c");
		for (const { mode, ahead } of monotonicCases) {
			await expect(
				getPlatformCronCheckpoint(db, `batch-${mode}`),
			).resolves.toBe(ahead);
		}
		await expect(
			listPlatformCronExecutionSummaries(db, ["batch"], summaryTime),
		).resolves.toMatchObject([
			{
				latestId: "batch",
				latestStatus: "success",
				latestAffectedRowCounts: finish.affectedRowCounts,
			},
		]);
	});

	it("rolls back a receipt when its checkpoint write fails", async () => {
		await expect(
			withPlatformCronWriteBatch(
				db,
				async () => {
					await recordPlatformCronExecutionFinish(db, {
						...finish,
						id: "rollback",
						scheduleId: "rollback",
					});
					await advancePlatformCronCheckpoint(db, {
						scheduleId: "invalid",
						mode: "newer",
						through: null as unknown as string,
					});
				},
				flush,
			),
		).rejects.toThrow();
		await expect(
			listPlatformCronExecutionSummaries(db, ["rollback"], summaryTime),
		).resolves.toEqual([]);
	});
});
