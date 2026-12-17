import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { tediPluginInstalls, tediPlugins } from "../schema/plugins";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import { readRetiredPluginTablesReport } from "./retired-plugin-tables-report";

async function fixture(store: "d1" | "postgres"): Promise<DbClient> {
	let db: DbClient;
	if (store === "d1") {
		const sqlite = createMigratedSqlite();
		onTestFinished(() => sqlite.close());
		db = createDbClient(createD1Facade(sqlite));
	} else {
		const pg = await createPGliteFacade();
		onTestFinished(pg.close);
		for (const migration of readMigrationFiles({
			migrationsFolder: fileURLToPath(
				new URL("../../drizzle-pg", import.meta.url),
			),
		}))
			for (const ddl of migration.sql) await pg.engine.exec(ddl);
		db = pg.db;
	}
	for (const id of ["org-a", "org-b"])
		await db.insert(coreTable(db, organizations)).values({
			id,
			name: id,
			slug: id,
			descopeTenantId: `tenant-${id}`,
		});
	await db.insert(coreTable(db, tediPlugins)).values({
		id: "plugin",
		slug: "plugin",
		name: "Plugin",
		type: "tool",
		version: "1.0.0",
		manifest: { zeta: 1, alpha: { nested: [true, null] } },
		authorOrgId: "org-a",
		createdAt: "2026-12-01 00:00:00",
		updatedAt: "2026-12-01 00:00:00",
	});
	for (const [id, orgId] of [
		["install-1", "org-a"],
		["install-2", "org-b"],
		["install-3", "org-a"],
	] as const)
		await db.insert(coreTable(db, tediPluginInstalls)).values({
			id,
			orgId,
			pluginId: "plugin",
			config: { b: "x", a: 2 },
			permissionsGranted: ["read"],
			installedAt: "2026-12-02 00:00:00",
			updatedAt: "2026-12-02 00:00:00",
		});
	return db;
}

describe("retired plugin tables report", () => {
	it("counts and hashes each organization's rows alike on D1 and Postgres", async () => {
		const deadline = Date.now() + 10_000;
		const d1 = await readRetiredPluginTablesReport(await fixture("d1"), {
			deadline,
		});
		const postgres = await readRetiredPluginTablesReport(
			await fixture("postgres"),
			{ deadline },
		);
		expect(d1.complete).toBe(true);
		expect(
			d1.rows.map((row) => [row.table, row.organizationId, row.rows]),
		).toEqual([
			["tedi_plugins", "org-a", 1],
			["tedi_plugin_installs", "org-a", 2],
			["tedi_plugin_installs", "org-b", 1],
			["tedi_plugin_events", null, 0],
		]);
		expect(postgres).toEqual(d1);
	});
});
