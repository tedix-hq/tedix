import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { createMigratedStore } from "../test/migrated-stores";
import { updateTediLastHeartbeat, updateTediRuntimeActivity } from "./tedis";

/**
 * The API runtime event handler (`insertRuntimeEvent` in
 * apps/api/src/rpc/routers/cognitive-runtime/events-policy.ts) passes its
 * request `context.db` straight into `updateTediRuntimeActivity`. That client
 * is the D1 session client under CORE_STORE=d1 and the adapted Postgres client
 * under CORE_STORE=postgres, so the activity/heartbeat clock update must write
 * the selected store's `tedis` row and stay monotonic on both dialects.
 */
for (const store of ["d1", "postgres"] as const)
	describe(`tedi activity clocks (${store})`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			const fixture = await createMigratedStore(store);
			db = fixture.db;
			close = fixture.close;
			await db
				.insert(coreTable(db, organizations))
				.values({ id: "org", name: "Example", slug: "example" });
			await db
				.insert(coreTable(db, tedis))
				.values([
					{ id: "tedi", organizationId: "org", name: "Tedi", slug: "tedi" },
				]);
		}, 30_000);
		afterAll(async () => {
			await close?.();
		});

		const clockRow = async () => {
			const table = coreTable(db, tedis);
			const [row] = await db
				.select({
					lastActivityAt: table.lastActivityAt,
					lastHeartbeatAt: table.lastHeartbeatAt,
					updatedAt: table.updatedAt,
				})
				.from(table)
				.where(eq(table.id, "tedi"))
				.limit(1);
			return row!;
		};

		it("advances the activity clock and never lets an out-of-order event regress it", async () => {
			// First event lands on a NULL clock.
			await updateTediRuntimeActivity(db, "tedi", "2026-11-29T05:00:00.000Z");
			expect(await clockRow()).toMatchObject({
				lastActivityAt: "2026-11-29T05:00:00.000Z",
				lastHeartbeatAt: null,
			});
			// A delayed/backfilled event with an older createdAt must not move
			// the clock backward.
			await updateTediRuntimeActivity(db, "tedi", "2026-11-29T04:00:00.000Z");
			expect((await clockRow()).lastActivityAt).toBe(
				"2026-11-29T05:00:00.000Z",
			);
			// A newer event advances it again.
			await updateTediRuntimeActivity(db, "tedi", "2026-11-29T06:00:00.000Z");
			expect((await clockRow()).lastActivityAt).toBe(
				"2026-11-29T06:00:00.000Z",
			);
		});

		it("advances the heartbeat clock on heartbeat events without touching the activity clock", async () => {
			await updateTediRuntimeActivity(db, "tedi", "2026-11-29T07:00:00.000Z", {
				heartbeat: true,
			});
			expect(await clockRow()).toMatchObject({
				lastActivityAt: "2026-11-29T06:00:00.000Z",
				lastHeartbeatAt: "2026-11-29T07:00:00.000Z",
			});
			await updateTediRuntimeActivity(db, "tedi", "2026-11-29T05:30:00.000Z", {
				heartbeat: true,
			});
			expect((await clockRow()).lastHeartbeatAt).toBe(
				"2026-11-29T07:00:00.000Z",
			);
		});

		it("stamps the heartbeat clock from the worker middleware on both stores", async () => {
			// The middleware write is an unconditional "now" stamp (no CASE):
			// it must parse as a real timestamp and leave the activity clock alone.
			const beforeMs = Date.now();
			await updateTediLastHeartbeat(db, "tedi");
			const row = await clockRow();
			expect(row.lastHeartbeatAt).not.toBeNull();
			const stampedMs = Date.parse(row.lastHeartbeatAt!);
			expect(stampedMs).toBeGreaterThanOrEqual(beforeMs);
			expect(stampedMs).toBeLessThanOrEqual(Date.now());
			expect(row.lastActivityAt).toBe("2026-11-29T06:00:00.000Z");
			expect(row.updatedAt).toBeTruthy();
		});

		it("writes the activity clock at most once per window", async () => {
			// Ten seconds after the stored 06:00 clock: inside the window, no write.
			await updateTediRuntimeActivity(db, "tedi", "2026-11-29T06:00:10.000Z");
			expect((await clockRow()).lastActivityAt).toBe(
				"2026-11-29T06:00:00.000Z",
			);
			// A full window after the stored clock: the write lands.
			await updateTediRuntimeActivity(db, "tedi", "2026-11-29T06:00:30.000Z");
			expect((await clockRow()).lastActivityAt).toBe(
				"2026-11-29T06:00:30.000Z",
			);
		});
	});
