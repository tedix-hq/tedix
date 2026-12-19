import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { createDbClient } from "../client";
import { coreTable } from "../core-store/client";
import {
	policyPacks,
	runtimeProfiles,
	workspaceTemplateSets,
} from "../schema/control-plane";
import { organizations } from "../schema/organizations";
import { tediRuntimeSnapshots } from "../schema/tedi-runtime";
import { tedis } from "../schema/tedis";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import { createMigratedPostgres } from "../test/test-postgres";
import { cleanupOldSnapshots } from "./tedi-runtime-records";

it("bounds each snapshot delete and the work per call while counting actual deletions", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-12-18T00:00:00.000Z"));
	onTestFinished(() => {
		vi.useRealTimers();
	});

	using sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		schemaDdl(
			organizations,
			runtimeProfiles,
			policyPacks,
			workspaceTemplateSets,
			tedis,
			tediRuntimeSnapshots,
		),
	);
	sqlite.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org', 'Org', 'org');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi', 'org', 'Tedi', 'tedi'),
			('other-tedi', 'org', 'Other Tedi', 'other-tedi');
		WITH RECURSIVE backlog(n) AS (
			VALUES (1)
			UNION ALL SELECT n + 1 FROM backlog WHERE n < 20003
		)
		INSERT INTO tedi_runtime_snapshots (id, tedi_id, observed_at)
		SELECT 'old-' || n, CASE WHEN n % 2 = 0 THEN 'tedi' ELSE 'other-tedi' END,
			'2026-12-10T00:00:00.000Z' FROM backlog;
		INSERT INTO tedi_runtime_snapshots (id, tedi_id, observed_at) VALUES
			('at-cutoff', 'tedi', '2026-12-11T00:00:00.000Z'),
			('recent', 'tedi', '2026-12-17T00:00:00.000Z');
	`);

	const count = sqlite.prepare(
		"SELECT count(*) AS remaining FROM tedi_runtime_snapshots",
	);
	const countsBeforeDeletes: unknown[] = [];
	const db = createDbClient(
		createD1Facade(sqlite, {
			onPrepare(query) {
				if (/^delete\b/i.test(query)) {
					countsBeforeDeletes.push(count.get()?.remaining);
				}
			},
		}),
	);

	expect(await cleanupOldSnapshots(db)).toBe(20_000);
	expect(countsBeforeDeletes).toEqual(
		Array.from({ length: 10 }, (_, batch) => 20_005 - batch * 2_000),
	);
	expect(count.get()?.remaining).toBe(5);

	countsBeforeDeletes.length = 0;
	expect(await cleanupOldSnapshots(db)).toBe(3);
	expect(countsBeforeDeletes).toEqual([5]);
	expect(
		await db
			.select({ id: tediRuntimeSnapshots.id })
			.from(tediRuntimeSnapshots)
			.orderBy(tediRuntimeSnapshots.id),
	).toEqual([{ id: "at-cutoff" }, { id: "recent" }]);
});

it("bounds snapshot deletions and preserves the cutoff on migrated Postgres", async () => {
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
	const snapshots = coreTable(db, tediRuntimeSnapshots);
	expect(
		await db.select({ id: snapshots.id }).from(snapshots).orderBy(snapshots.id),
	).toEqual([{ id: "at-cutoff" }, { id: "recent" }]);
	expect(await cleanupOldSnapshots(db)).toBe(0);
});
