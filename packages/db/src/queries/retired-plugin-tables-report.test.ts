import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../client";
import { createMigratedPostgres } from "../test/test-postgres";
import { readRetiredPluginTablesReport } from "./retired-plugin-tables-report";
import {
	organizations,
	tediPluginInstalls,
	tediPlugins,
} from "../schema-pg/core";

async function fixture(): Promise<DbClient> {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	for (const id of ["org-a", "org-b"])
		await db.insert(organizations).values({
			id,
			name: id,
			slug: id,
			descopeTenantId: `tenant-${id}`,
		});
	await db.insert(tediPlugins).values({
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
		await db.insert(tediPluginInstalls).values({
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
	it("counts and hashes each organization's rows", async () => {
		const report = await readRetiredPluginTablesReport(await fixture(), {
			deadline: Date.now() + 10_000,
		});
		expect(report.complete).toBe(true);
		expect(
			report.rows.map((row) => [row.table, row.organizationId, row.rows]),
		).toEqual([
			["tedi_plugins", "org-a", 1],
			["tedi_plugin_installs", "org-a", 2],
			["tedi_plugin_installs", "org-b", 1],
			["tedi_plugin_events", null, 0],
		]);
	});
});
