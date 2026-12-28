import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { cleanupOldSnapshots } from "./tedi-runtime-records";
import { tediRuntimeSnapshots } from "../schema-pg/tables/tedis";

it("bounds snapshot deletions and preserves the cutoff", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-12-18T00:00:00.000Z"));
	onTestFinished(() => {
		vi.useRealTimers();
	});

	const countsBeforeDeletes: Promise<number>[] = [];
	const { db, engine, close } = await createMigratedPostgres((query) => {
		// The fixture queues this read on the same session just before the delete.
		if (/^delete\b/i.test(query)) countsBeforeDeletes.push(count());
	});
	onTestFinished(close);
	const count = async () => {
		const { rows } = await engine.query<{ remaining: number }>(
			"SELECT count(*)::int AS remaining FROM tedi_runtime_snapshots",
		);
		return rows[0]!.remaining;
	};
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org', 'Org', 'org');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi', 'org', 'Tedi', 'tedi'),
			('other-tedi', 'org', 'Other Tedi', 'other-tedi');
		INSERT INTO tedi_runtime_snapshots (id, tedi_id, observed_at)
		SELECT 'old-' || n, CASE WHEN n % 2 = 0 THEN 'tedi' ELSE 'other-tedi' END,
			'2026-12-10T00:00:00.000Z' FROM generate_series(1, 20003) AS n;
		INSERT INTO tedi_runtime_snapshots (id, tedi_id, observed_at) VALUES
			('at-cutoff', 'tedi', '2026-12-11T00:00:00.000Z'),
			('recent', 'tedi', '2026-12-17T00:00:00.000Z');
	`);

	expect(await cleanupOldSnapshots(db)).toBe(20_000);
	expect(await Promise.all(countsBeforeDeletes)).toEqual(
		Array.from({ length: 10 }, (_, batch) => 20_005 - batch * 2_000),
	);
	expect(await count()).toBe(5);

	countsBeforeDeletes.length = 0;
	expect(await cleanupOldSnapshots(db)).toBe(3);
	expect(await Promise.all(countsBeforeDeletes)).toEqual([5]);
	expect(
		await db
			.select({ id: tediRuntimeSnapshots.id })
			.from(tediRuntimeSnapshots)
			.orderBy(tediRuntimeSnapshots.id),
	).toEqual([{ id: "at-cutoff" }, { id: "recent" }]);
	expect(await cleanupOldSnapshots(db)).toBe(0);
});
