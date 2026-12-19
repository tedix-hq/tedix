import { DatabaseSync } from "node:sqlite";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { describe, expect, it } from "vite-plus/test";
import {
	runPlatformCronPath,
	withPlatformCronReceipts,
} from "./platform-cron-receipts";
import { createDbQueryClient } from "@tedix/db/query-client";
import { advancePlatformCronCheckpoint } from "@tedix/db/queries/platform-cron-executions/checkpoints";

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
		CREATE TABLE platform_cron_checkpoints (schedule_id TEXT PRIMARY KEY, through TEXT NOT NULL, cursor TEXT);
		CREATE TABLE platform_cron_executions (
			id TEXT PRIMARY KEY NOT NULL,
			schedule_id TEXT NOT NULL,
			cron TEXT NOT NULL,
			scheduled_at TEXT NOT NULL,
			started_at TEXT NOT NULL,
			finished_at TEXT,
			status TEXT NOT NULL DEFAULT 'running',
			duration_ms INTEGER,
			affected_row_counts TEXT NOT NULL DEFAULT '{}',
			error TEXT,
			created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		);
		CREATE UNIQUE INDEX idx_platform_cron_executions_fire
			ON platform_cron_executions (schedule_id, scheduled_at);
	`);
	return {
		env: { DB: createD1Facade(sqlite) } as CloudflareEnv,
		event: {
			cron: "1-59/2 * * * *",
			scheduledTime: Date.parse("2026-08-09T02:00:00.000Z"),
			noRetry: () => {},
		} as ScheduledController,
		sqlite,
	};
}

describe("platform cron path receipts", () => {
	it("preserves monotonic checkpoint guards and cursor ownership in a batch", async () => {
		const { env, sqlite } = fixture();
		const db = createDbQueryClient(env.DB);
		sqlite.exec(
			`INSERT INTO platform_cron_checkpoints VALUES ('numeric', '9', '{"key":"keep"}'), ('newer', '3', NULL), ('cas', '3', NULL)`,
		);
		const cursor = { changedAt: "4", key: "new", tediId: "test" };
		await withPlatformCronReceipts(env, async () => {
			await advancePlatformCronCheckpoint(db, {
				scheduleId: "numeric",
				through: "10",
				mode: "numeric",
			});
			await advancePlatformCronCheckpoint(db, {
				scheduleId: "numeric",
				through: "2",
				mode: "numeric",
			});
			await advancePlatformCronCheckpoint(db, {
				scheduleId: "newer",
				through: "2",
				mode: "newer",
				cursor,
			});
			await advancePlatformCronCheckpoint(db, {
				scheduleId: "cas",
				through: "4",
				mode: "cas",
				previous: null,
			});
		});
		expect(
			sqlite
				.prepare(
					"SELECT schedule_id, through, cursor FROM platform_cron_checkpoints ORDER BY schedule_id",
				)
				.all(),
		).toEqual([
			{ schedule_id: "cas", through: "3", cursor: null },
			{ schedule_id: "newer", through: "3", cursor: null },
			{ schedule_id: "numeric", through: "10", cursor: '{"key":"keep"}' },
		]);
		await withPlatformCronReceipts(env, async () => {
			await advancePlatformCronCheckpoint(db, {
				scheduleId: "newer",
				through: "4",
				mode: "newer",
				cursor,
			});
		});
		expect(
			sqlite
				.prepare(
					"SELECT through, cursor FROM platform_cron_checkpoints WHERE schedule_id = 'newer'",
				)
				.get(),
		).toEqual({ through: "4", cursor: JSON.stringify(cursor) });
	});

	it("seals a content-free cause chain before rethrowing the original error", async () => {
		const { env, event, sqlite } = fixture();
		const secret = "Bearer sensitive-provider-token";
		const failure = new Error(`provider failed: ${secret}`, {
			cause: new TypeError(`invalid response: ${secret}`),
		});

		await expect(
			runPlatformCronPath(env, event, "provider-sync", async () => {
				throw failure;
			}),
		).rejects.toBe(failure);

		const row = sqlite
			.prepare(
				"SELECT status, duration_ms AS durationMs, error FROM platform_cron_executions",
			)
			.get() as { status: string; durationMs: number; error: string };
		expect(row.status).toBe("failure");
		expect(row.durationMs).toBeGreaterThanOrEqual(0);
		expect(JSON.parse(row.error)).toEqual({
			type: "Error",
			cause: { type: "TypeError" },
			causeChain: [{}],
		});
		expect(row.error).not.toContain(secret);
	});
});
