import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../client";
import { apps } from "../schema/apps";
import { appCatalog } from "../schema/catalog";
import {
	appCatalogMcpPrompts,
	appCatalogMcpResources,
	appCatalogMcpResourceTemplates,
} from "../schema/catalog-mcp";
import { appToolCspDomains } from "../schema/configuration";
import { appTools } from "../schema/tools";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import { getAppsBySlugsWithTools } from "./app-records";

const DATE = "2026-10-21";

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	// Allow legacy references whose catalog metadata is missing.
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(
			apps,
			appTools,
			appToolCspDomains,
			appCatalog,
			appCatalogMcpResources,
			appCatalogMcpResourceTemplates,
			appCatalogMcpPrompts,
		),
	);
	const insertApp = sqlite.prepare(
		"INSERT INTO apps (id, organization_id, slug, name, catalog_app_id, created_at, updated_at) VALUES (?1, 'org-fictional', ?1, ?1, ?2, ?3, ?3)",
	);
	const insertCatalog = sqlite.prepare(
		"INSERT INTO app_catalog (id, slug, name, connector_type, last_synced_at, base_url) VALUES (?1, ?1, ?1, 'mcp', ?2, ?3)",
	);
	const insertResource = sqlite.prepare(
		"INSERT INTO app_catalog_mcp_resources (id, catalog_app_id, uri, removed_at, detected_at, last_seen_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
	);
	const insertTemplate = sqlite.prepare(
		"INSERT INTO app_catalog_mcp_resource_templates (id, catalog_app_id, name, uri_template, removed_at, detected_at, last_seen_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
	);
	const insertPrompt = sqlite.prepare(
		"INSERT INTO app_catalog_mcp_prompts (id, catalog_app_id, prompt_name, removed_at, detected_at, last_seen_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
	);
	return {
		sqlite,
		addApp(slug: string, catalogId: string | null) {
			insertApp.run(slug, catalogId, DATE);
		},
		addCatalog(id: string) {
			insertCatalog.run(id, DATE, `https://${id}.example`);
		},
		addEntries(
			catalogId: string,
			key: string,
			removedAt: string | null = null,
		) {
			const uri = `fictional://${key}`;
			insertResource.run(
				`${catalogId}-resource-${key}`,
				catalogId,
				uri,
				removedAt,
				DATE,
			);
			insertTemplate.run(
				`${catalogId}-template-${key}`,
				catalogId,
				key,
				`${uri}/{id}`,
				removedAt,
				DATE,
			);
			insertPrompt.run(
				`${catalogId}-prompt-${key}`,
				catalogId,
				key,
				removedAt,
				DATE,
			);
		},
	};
}

function visibleEntries(catalogId: string) {
	return {
		catalogResources: ["alpha", "zeta"].map((key) => ({
			id: `${catalogId}-resource-${key}`,
			uri: `fictional://${key}`,
		})),
		catalogResourceTemplates: ["alpha", "zeta"].map((key) => ({
			id: `${catalogId}-template-${key}`,
			uriTemplate: `fictional://${key}/{id}`,
		})),
		catalogPrompts: ["alpha", "zeta"].map((key) => ({
			id: `${catalogId}-prompt-${key}`,
			promptName: key,
		})),
	};
}

// D1-only: asserts D1's 100-parameter limit and dangling catalog references that Postgres foreign keys reject.
it("isolates visible catalog entries above D1's 100-parameter limit", async () => {
	const { sqlite, addApp, addCatalog, addEntries } = fixture();
	const catalogIds = Array.from(
		{ length: 101 },
		(_, index) => `catalog-${index}`,
	);
	for (const id of catalogIds) {
		addCatalog(id);
		addApp(`app-${id}`, id);
		// Reuse natural keys across catalogs and insert out of sort order.
		addEntries(id, "zeta");
		addEntries(id, "removed", DATE);
		addEntries(id, "alpha");
	}
	addApp("alias", "catalog-100");
	addApp("unlinked", null);
	addApp("empty", "empty");
	addCatalog("empty");
	addApp("removed-only", "removed-only");
	addCatalog("removed-only");
	addEntries("removed-only", "removed", DATE);
	addApp("dangling", "missing");
	addEntries("missing", "zeta");
	addEntries("missing", "alpha");
	addApp("dangling-empty", "missing-empty");

	const facade = createD1Facade(sqlite);
	const executeBatch = facade.batch.bind(facade);
	let batchCount = 0;
	facade.batch = (statements) => {
		batchCount++;
		return executeBatch(statements);
	};
	const client = createDbClient(facade);
	const slugs = [
		...catalogIds.map((id) => `app-${id}`),
		"alias",
		"unlinked",
		"empty",
		"removed-only",
		"dangling",
		"dangling-empty",
	];
	const results = await getAppsBySlugsWithTools(
		client,
		slugs.map((slug) => ({ slug, includeTools: false })),
	);
	const noEntries = {
		catalogResources: [],
		catalogResourceTemplates: [],
		catalogPrompts: [],
	};
	const expected = [
		...catalogIds.map((id) => ({
			catalogMcp: { id, slug: id, baseUrl: `https://${id}.example` },
			...visibleEntries(id),
		})),
		{ catalogMcp: { id: "catalog-100" }, ...visibleEntries("catalog-100") },
		{ app: { catalogAppId: null }, catalogMcp: null, ...noEntries },
		{ catalogMcp: { id: "empty" }, ...noEntries },
		{ catalogMcp: { id: "removed-only" }, ...noEntries },
		{ catalogMcp: null, ...visibleEntries("missing") },
		{ app: { catalogAppId: "missing-empty" }, catalogMcp: null, ...noEntries },
	];
	expect(results).toHaveLength(expected.length);
	for (const [index, surface] of expected.entries()) {
		expect(results[index], slugs[index]).toMatchObject(surface);
	}
	expect(batchCount).toBe(1);
});
