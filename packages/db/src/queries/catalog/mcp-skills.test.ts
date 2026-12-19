import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { appCatalogMcpSkills } from "../../schema/catalog-mcp";
import { createMigratedPostgres } from "../../test/test-postgres";
import { syncCatalogMcpSkills } from "./mcp-skills";

async function realDb(): Promise<DbClient> {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO catalog.app_catalog (id, slug, name, connector_type, last_synced_at)
		VALUES ('app-1', 'one', 'One', 'MCP', '2026-01-01T00:00:00Z'),
		       ('app-2', 'two', 'Two', 'MCP', '2026-01-01T00:00:00Z');
	`);
	return db;
}

const sha256 = `sha256:${"a".repeat(64)}`;

describe("syncCatalogMcpSkills", () => {
	it("stores complete manifests with app-scoped URI identity", async () => {
		const db = await realDb();
		const skill = {
			skillUri: "skill://refunds/SKILL.md",
			frontmatter: { name: "refunds", description: "Process refunds" },
			resources: [
				{ uri: "skill://refunds/SKILL.md", digest: sha256, size: 50 },
			],
		};

		expect(await syncCatalogMcpSkills(db, "app-1", [skill])).toEqual({
			added: 1,
			updated: 0,
			removed: 0,
		});
		expect(await syncCatalogMcpSkills(db, "app-2", [skill])).toEqual({
			added: 1,
			updated: 0,
			removed: 0,
		});

		const rows = await db.select().from(coreTable(db, appCatalogMcpSkills));
		expect(rows).toHaveLength(2);
		expect(rows.map((row) => row.catalogAppId).sort()).toEqual([
			"app-1",
			"app-2",
		]);
		expect(rows[0]?.resources).toEqual(skill.resources);
	});

	it("updates an observed manifest but leaves omitted skills intact", async () => {
		const db = await realDb();
		const skills = () => db.select().from(coreTable(db, appCatalogMcpSkills));
		const original = {
			skillUri: "skill://acme/refunds/SKILL.md",
			frontmatter: { name: "refunds", description: "Old description" },
			resources: "dynamic" as const,
		};
		await syncCatalogMcpSkills(db, "app-1", [original]);
		const before = (await skills())[0];

		const updated = {
			...original,
			frontmatter: { name: "refunds", description: "New description" },
			resources: [{ uri: original.skillUri, digest: sha256, size: 80 }],
		};
		expect(await syncCatalogMcpSkills(db, "app-1", [updated])).toEqual({
			added: 0,
			updated: 1,
			removed: 0,
		});
		const after = (await skills())[0];
		expect(after?.detectedAt).toBe(before?.detectedAt);
		expect(after?.frontmatter).toEqual(updated.frontmatter);
		expect(after?.resources).toEqual(updated.resources);

		// An empty/partial list is not evidence that an earlier skill was removed.
		expect(await syncCatalogMcpSkills(db, "app-1", [])).toEqual({
			added: 0,
			updated: 0,
			removed: 0,
		});
		expect(await skills()).toHaveLength(1);
	});
});
