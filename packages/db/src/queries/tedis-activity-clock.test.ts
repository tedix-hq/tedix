import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { updateTediLastHeartbeat, updateTediRuntimeActivity } from "./tedis";
import { organizations } from "../schema-pg/tables/access";
import { tedis } from "../schema-pg/tables/tedis";
import { createMigratedPostgres } from "../test/test-postgres";

/**
 * The API runtime event handler (`insertRuntimeEvent` in
 * apps/api/src/rpc/routers/cognitive-runtime/events-policy.ts) passes its
 * request `context.db` straight into `updateTediRuntimeActivity`, so the
 * activity/heartbeat clock update must stay monotonic.
 */
describe("tedi activity clocks", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	beforeAll(async () => {
		const fixture = await createMigratedPostgres();
		db = fixture.db;
		close = fixture.close;
		await db
			.insert(organizations)
			.values({ id: "org", name: "Example", slug: "example" });
		await db.insert(tedis).values([
			{
				runtimeProfileId: "fixture-runtime",
				id: "tedi",
				organizationId: "org",
				name: "Tedi",
				slug: "tedi",
			},
		]);
	}, 30_000);
	afterAll(async () => {
		await close?.();
	});

	const clockRow = async () => {
		const [row] = await db
			.select({
				lastActivityAt: tedis.lastActivityAt,
				lastHeartbeatAt: tedis.lastHeartbeatAt,
				updatedAt: tedis.updatedAt,
			})
			.from(tedis)
			.where(eq(tedis.id, "tedi"))
			.limit(1);
		return row!;
	};

	it("keeps activity and heartbeat independent and monotonic across delayed and throttled writes", async () => {
		// First event lands on a NULL clock.
		await updateTediRuntimeActivity(db, "tedi", "2026-11-29T05:00:00.000Z");
		expect(await clockRow()).toMatchObject({
			lastActivityAt: "2026-11-29T05:00:00.000Z",
			lastHeartbeatAt: null,
		});
		// A delayed/backfilled event with an older createdAt must not move
		// the clock backward.
		await updateTediRuntimeActivity(db, "tedi", "2026-11-29T04:00:00.000Z");
		expect((await clockRow()).lastActivityAt).toBe("2026-11-29T05:00:00.000Z");
		// A newer event advances it again.
		await updateTediRuntimeActivity(db, "tedi", "2026-11-29T06:00:00.000Z");
		expect((await clockRow()).lastActivityAt).toBe("2026-11-29T06:00:00.000Z");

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
		expect((await clockRow()).lastHeartbeatAt).toBe("2026-11-29T07:00:00.000Z");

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

		// Ten seconds after the stored 06:00 clock: inside the window, no write.
		await updateTediRuntimeActivity(db, "tedi", "2026-11-29T06:00:10.000Z");
		expect((await clockRow()).lastActivityAt).toBe("2026-11-29T06:00:00.000Z");
		// A full window after the stored clock: the write lands.
		await updateTediRuntimeActivity(db, "tedi", "2026-11-29T06:00:30.000Z");
		expect((await clockRow()).lastActivityAt).toBe("2026-11-29T06:00:30.000Z");
	});
});
