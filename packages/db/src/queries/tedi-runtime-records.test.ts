import { DatabaseSync } from "node:sqlite";
import { sql } from "drizzle-orm";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { createDbClient } from "../client";
import {
	policyPacks,
	runtimeProfiles,
	workspaceTemplateSets,
} from "../schema/control-plane";
import { organizations } from "../schema/organizations";
import { tediRuntimeSnapshots } from "../schema/tedi-runtime";
import { tedis } from "../schema/tedis";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedStore } from "../test/migrated-stores";
import { schemaDdl } from "../test/schema-ddl";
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

it("counts all batches on the Postgres core store", async () => {
	const { db, close } = await createMigratedStore("postgres");
	onTestFinished(close);
	await db.run(sql`
		INSERT INTO organizations (id, name, slug) VALUES ('org', 'Org', 'org')
	`);
	await db.run(sql`
		INSERT INTO tedis (id, organization_id, name, slug)
		VALUES ('tedi', 'org', 'Tedi', 'tedi')
	`);
	await db.run(sql`
		INSERT INTO tedi_runtime_snapshots (id, tedi_id, observed_at)
		SELECT 'old-' || n, 'tedi', '2000-01-01T00:00:00.000Z'
		FROM generate_series(1, 2001) AS n
	`);

	expect(await cleanupOldSnapshots(db)).toBe(2_001);
	expect(await cleanupOldSnapshots(db)).toBe(0);
});
