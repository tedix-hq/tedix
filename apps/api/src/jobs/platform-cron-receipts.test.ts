import { coreQueryDb, withCoreStore } from "@tedix/db/core-store/scope";
import { describe, expect, it } from "vite-plus/test";
import {
	runPlatformCronPath,
	withPlatformCronReceipts,
} from "./platform-cron-receipts";
import { advancePlatformCronCheckpoint } from "@tedix/db/queries/platform-cron-executions/checkpoints";
import { migratedCoreDatabase } from "../../test/core-postgres";

async function fixture() {
	const { url } = await migratedCoreDatabase();
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv;
	return {
		env,
		run: <T>(fn: () => Promise<T>) => withCoreStore(env, fn),
		event: {
			cron: "1-59/2 * * * *",
			scheduledTime: Date.parse("2026-08-09T02:00:00.000Z"),
			noRetry: () => {},
		} as ScheduledController,
	};
}

describe("platform cron path receipts", () => {
	it("preserves monotonic checkpoint guards and cursor ownership in a batch", async () => {
		const { env, run } = await fixture();
		const cursor = { changedAt: "4", key: "new", tediId: "test" };
		await run(async () => {
			const db = coreQueryDb(env);
			await db.run(
				`INSERT INTO platform_cron_checkpoints VALUES ('numeric', '9', '{"key":"keep"}'), ('newer', '3', NULL), ('cas', '3', NULL)`,
			);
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
				await db.all(
					"SELECT schedule_id, through, cursor FROM platform_cron_checkpoints ORDER BY schedule_id",
				),
			).toEqual([
				{ schedule_id: "cas", through: "3", cursor: null },
				{ schedule_id: "newer", through: "3", cursor: null },
				{ schedule_id: "numeric", through: "10", cursor: { key: "keep" } },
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
				await db.get(
					"SELECT through, cursor FROM platform_cron_checkpoints WHERE schedule_id = 'newer'",
				),
			).toEqual({ through: "4", cursor });
		});
	});

	it("seals a content-free cause chain before rethrowing the original error", async () => {
		const { env, event, run } = await fixture();
		const secret = "Bearer sensitive-provider-token";
		const failure = new Error(`provider failed: ${secret}`, {
			cause: new TypeError(`invalid response: ${secret}`),
		});

		await expect(
			run(() =>
				runPlatformCronPath(env, event, "provider-sync", async () => {
					throw failure;
				}),
			),
		).rejects.toBe(failure);

		const row = await run(() =>
			coreQueryDb(env).get<{
				status: string;
				durationMs: number;
				error: string;
			}>(
				`SELECT status, duration_ms::integer AS "durationMs", error FROM platform_cron_executions`,
			),
		);
		if (!row) throw new Error("Missing cron failure receipt");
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
