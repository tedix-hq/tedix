import { createMigratedPostgres } from "../test/test-postgres";
import { tenantBundles } from "../schema-pg/tables/mcp";
import { expect, test } from "vite-plus/test";

test("retention protects active, future, newest compressed and captured generations", async () => {
	const { listPrunableTenantBundles, deleteTenantBundleRow } =
		await import("./tenant-bundles");
	const { db, pg, engine, close } = await createMigratedPostgres();
	try {
		await pg.insert(tenantBundles).values(
			[
				...Array.from({ length: 12 }, (_, index) => ({
					id: `a${index + 1}`,
					slug: "acme",
					version: index + 1,
					isActive: index === 10,
				})),
				{ id: "other", slug: "other", version: 1, isActive: true },
			].map((bundle) => ({
				...bundle,
				r2Prefix: "bundles/example",
				mainModule: "index.js",
				etag: "example",
				modulesJson: [],
				deployedAt: "2026-12-01T00:00:00.000Z",
			})),
		);
		const evidence = {
			compressedVersions: [2, 3, 4, 5, 6, 7, 8, 9],
			referencedVersions: [1],
		};
		expect(
			(await listPrunableTenantBundles(db, "acme", 5, evidence)).map(
				(b) => b.version,
			),
		).toEqual([2, 3, 4, 10]);
		expect(
			(await listPrunableTenantBundles(db, "acme", 0, evidence)).map(
				(b) => b.version,
			),
		).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
		expect(await listPrunableTenantBundles(db, "missing", 5, evidence)).toEqual(
			[],
		);
		expect(await deleteTenantBundleRow(db, "acme", 11)).toBe(false);
		expect(await deleteTenantBundleRow(db, "acme", 12)).toBe(false);
		expect(await deleteTenantBundleRow(db, "acme", 2)).toBe(true);
		expect(await deleteTenantBundleRow(db, "acme", 2)).toBe(false);
		// A rollback that moves active behind the candidate closes the delete guard.
		await engine.exec(
			"UPDATE tenant_bundles SET is_active = (version = 3) WHERE slug = 'acme'",
		);
		expect(await deleteTenantBundleRow(db, "acme", 4)).toBe(false);
		await engine.exec(
			"UPDATE tenant_bundles SET is_active = false WHERE slug = 'acme'",
		);
		expect(await listPrunableTenantBundles(db, "acme", 5, evidence)).toEqual(
			[],
		);
		expect(await deleteTenantBundleRow(db, "acme", 4)).toBe(false);
	} finally {
		await close();
	}
});
