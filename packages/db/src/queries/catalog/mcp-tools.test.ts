import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { NewCatalogApp } from "../../schema/catalog";
import { createMigratedPostgres } from "../../test/test-postgres";
import { checkCatalogIntegrity } from "@tedix/db/queries/catalog/catalog-integrity";
import {
	syncCatalogMcpPrompts,
	syncCatalogMcpResources,
	syncCatalogMcpResourceTemplates,
} from "@tedix/db/queries/catalog/catalog-surface-sync";
import {
	getCatalogMcpTools,
	syncCatalogMcpTools,
} from "@tedix/db/queries/catalog/catalog-tool-sync";
import { listInstalledMcpCatalogApps } from "./catalog-health-apps";
import { catalogTables } from "./catalog-tables";
import { getLatestDriftReports, saveDriftReport } from "./drift-reports";
import { getCatalogAppById } from "./get-app";
import { checkUpstreamDrift } from "./upstream-drift";

const CATALOG_APP_ID = "catalog-example";
const catalogDefaults = {
	name: "Example",
	connectorType: "MCP",
	toolSource: "upstream_mcp",
	status: "ENABLED",
	lastSyncedAt: "2026-09-20T00:00:00.000Z",
	mcpEndpointNormalized: "https://example.test/mcp",
} satisfies Partial<NewCatalogApp>;

async function setup() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	return { db, engine, ...catalogTables(db) };
}

async function setupCatalog(
	overrides: Pick<NewCatalogApp, "mcpToolCount" | "hasWrites"> = {},
) {
	const fixture = await setup();
	await fixture.db.insert(fixture.appCatalog).values({
		...catalogDefaults,
		id: CATALOG_APP_ID,
		slug: "example",
		...overrides,
	});
	return fixture;
}

it("pages through enabled upstream catalog entries once regardless of install count", async () => {
	const { db, engine, appCatalog, apps } = await setup();
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org')",
	);
	await db.insert(appCatalog).values([
		{ ...catalogDefaults, id: "a", slug: "a" },
		{ ...catalogDefaults, id: "b", slug: "b" },
		{ ...catalogDefaults, id: "c", slug: "c" },
	]);
	const install = { name: "Example", organizationId: "org" };
	await db.insert(apps).values([
		{ ...install, id: "a1", slug: "a1", catalogAppId: "a" },
		{ ...install, id: "a2", slug: "a2", catalogAppId: "a" },
		{ ...install, id: "c1", slug: "c1", catalogAppId: "c" },
	]);
	expect(
		(await listInstalledMcpCatalogApps(db, "", 1)).map(({ id }) => id),
	).toEqual(["a"]);
	expect(
		(await listInstalledMcpCatalogApps(db, "a", 5)).map(({ id }) => id),
	).toEqual(["c"]);
});

it("keeps active tools and the open drift report when upstream lists no tools", async () => {
	const { db } = await setupCatalog();
	await syncCatalogMcpTools(db, CATALOG_APP_ID, [{ name: "get_page" }]);
	await saveDriftReport(db, {
		catalogAppId: CATALOG_APP_ID,
		catalogAppName: catalogDefaults.name,
		addedTools: 1,
		removedTools: 0,
		changedTools: 0,
		drifts: [{ toolName: "get_page", driftType: "new_upstream" }],
		summary: "A tool was added upstream",
	});

	const result = await checkUpstreamDrift(db, CATALOG_APP_ID, async () => ({
		kind: "listed",
		tools: [],
	}));

	const tools = await getCatalogMcpTools(db, CATALOG_APP_ID, {
		includeRemoved: true,
	});
	expect(tools).toMatchObject([{ toolName: "get_page", removedAt: null }]);
	const reports = await getLatestDriftReports(db, {
		catalogAppId: CATALOG_APP_ID,
	});
	expect(reports).toMatchObject([{ resolvedAt: null }]);
	expect(result).toEqual({
		addedTools: 0,
		removedTools: 0,
		changedTools: 0,
		drifts: [],
	});
});

it("counts multiple drift entries for one tool once and reconciles the snapshot", async () => {
	const { db, appCatalogMcpTools } = await setupCatalog();
	await syncCatalogMcpTools(db, CATALOG_APP_ID, [
		{ name: "search_pages", description: "Search", title: "Search" },
		{ name: "get_page", description: "Read a page" },
		{ name: "old_tool" },
	]);
	const [returning] = await db
		.update(appCatalogMcpTools)
		.set({ removedAt: "2026-09-20T00:00:00.000Z" })
		.where(eq(appCatalogMcpTools.toolName, "get_page"))
		.returning({ id: appCatalogMcpTools.id });
	if (!returning) throw new Error("Missing get_page snapshot");

	const outputSchema = {
		type: "object",
		properties: { found: { type: "boolean" } },
	};
	const result = await checkUpstreamDrift(db, CATALOG_APP_ID, async () => ({
		kind: "listed",
		tools: [
			{
				name: "search_pages",
				description: "Search pages",
				title: "Page search",
				outputSchema,
			},
			{ name: "get_page" },
			{ name: "list_pages" },
		],
	}));

	expect(result).toMatchObject({
		addedTools: 2,
		removedTools: 1,
		changedTools: 1,
		drifts: [
			{ toolName: "search_pages", driftType: "schema_changed" },
			{ toolName: "search_pages", driftType: "description_changed" },
			{ toolName: "search_pages", driftType: "metadata_changed" },
			{
				toolName: "get_page",
				driftType: "new_upstream",
				catalogToolId: returning.id,
			},
			{ toolName: "list_pages", driftType: "new_upstream" },
			{ toolName: "old_tool", driftType: "removed_upstream" },
		],
	});
	expect(
		await getCatalogMcpTools(db, CATALOG_APP_ID, { includeRemoved: true }),
	).toMatchObject([
		{
			toolName: "get_page",
			id: returning.id,
			description: "Read a page",
			removedAt: null,
		},
		{ toolName: "list_pages", removedAt: null },
		{ toolName: "old_tool", removedAt: expect.any(String) },
		{
			toolName: "search_pages",
			title: "Page search",
			outputSchema,
			removedAt: null,
		},
	]);
});

describe("syncCatalogMcpTools", () => {
	it("persists output-only drift and reports it only when the schema changes", async () => {
		const { db, appCatalogMcpTools } = await setupCatalog();
		const before = {
			type: "object",
			additionalProperties: false,
			properties: {},
		};
		const after = {
			...before,
			properties: { maxCreditsReached: { type: "boolean" } },
		};
		await syncCatalogMcpTools(db, CATALOG_APP_ID, [
			{ name: "search_pages", outputSchema: before },
		]);
		const liveTools = [{ name: "search_pages", outputSchema: after }];
		const result = await syncCatalogMcpTools(db, CATALOG_APP_ID, liveTools);
		expect(result.drifts).toContainEqual(
			expect.objectContaining({
				toolName: "search_pages",
				driftType: "schema_changed",
				upstreamOutputSchema: after,
			}),
		);
		const [stored] = await db.select().from(appCatalogMcpTools);
		expect(stored?.outputSchema).toEqual(after);
		expect(
			(await syncCatalogMcpTools(db, CATALOG_APP_ID, liveTools)).drifts,
		).toEqual([]);
	});

	it("reconciles write labels through full and partial inventories", async () => {
		const { db } = await setupCatalog({ hasWrites: false });
		const read = { name: "list_pages", annotations: { readOnlyHint: true } };
		const write = { name: "publish", annotations: { readOnlyHint: false } };
		const label = async () =>
			(await getCatalogAppById(db, CATALOG_APP_ID))?.hasWrites;
		await syncCatalogMcpTools(db, CATALOG_APP_ID, [read, write]);
		expect(await label()).toBe(true);
		await syncCatalogMcpTools(db, CATALOG_APP_ID, [read], { mode: "partial" });
		expect(await label()).toBe(true);
		await syncCatalogMcpTools(db, CATALOG_APP_ID, [read]);
		expect(await label()).toBe(false);
		await syncCatalogMcpTools(db, CATALOG_APP_ID, [{ name: "unknown" }]);
		expect(await label()).toBe(true);
		await syncCatalogMcpTools(db, CATALOG_APP_ID, []);
		expect(await label()).toBe(false);
	});

	it("stores only ToolAnnotations keys and parks upstream extras in _meta", async () => {
		const { db, appCatalogMcpTools } = await setupCatalog();
		const cost = { usd: 0.02, unit: "call" };
		const annotations = { readOnlyHint: false, cost };
		await syncCatalogMcpTools(db, CATALOG_APP_ID, [
			{ name: "render_deck", annotations, _meta: { audience: ["user"] } },
		]);
		const [row] = await db
			.select({
				annotations: appCatalogMcpTools.annotations,
				meta: appCatalogMcpTools.meta,
			})
			.from(appCatalogMcpTools);
		expect(row).toEqual({
			annotations: { readOnlyHint: false },
			meta: {
				audience: ["user"],
				"tedix/upstreamAnnotations": { cost },
			},
		});
	});

	it("registers a large MCP inventory in one write batch", async () => {
		const { db } = await setupCatalog();
		const batch = vi.spyOn(db, "batch");
		const tools = Array.from({ length: 89 }, (_, index) => ({
			name: `search_tool_${index}`,
		}));

		await syncCatalogMcpTools(db, CATALOG_APP_ID, tools);
		expect(batch).toHaveBeenCalledTimes(1);
		expect(
			(await getCatalogMcpTools(db, CATALOG_APP_ID)).map(
				(tool) => tool.toolName,
			),
		).toEqual(tools.map((tool) => tool.name).sort());

		const catalogApp = await getCatalogAppById(db, CATALOG_APP_ID);
		expect(catalogApp?.mcpToolCount).toBe(tools.length);
	});
});

it("repairs a stale positive count with no snapshot rows", async () => {
	const { db } = await setupCatalog({ mcpToolCount: 25 });
	await checkCatalogIntegrity(db, {
		catalogAppId: CATALOG_APP_ID,
		apply: true,
	});

	const catalogApp = await getCatalogAppById(db, CATALOG_APP_ID);
	expect(catalogApp?.mcpToolCount).toBe(0);
});

it("preserves resource, resource template, and prompt metadata", async () => {
	const {
		db,
		appCatalogMcpResources,
		appCatalogMcpResourceTemplates,
		appCatalogMcpPrompts,
	} = await setupCatalog();
	const metadata = {
		icons: [{ src: "https://example.test/icon.svg", sizes: ["48x48"] }],
		annotations: { audience: ["assistant"], priority: 0.7 },
	};
	const meta = { "vendor.example/extension": { enabled: true } };
	const upstreamMetadata = { ...metadata, _meta: meta };
	const storedMetadata = { ...metadata, meta };

	await syncCatalogMcpResources(db, CATALOG_APP_ID, [
		{ uri: "docs://pages/home", title: "Home page", ...upstreamMetadata },
	]);
	await syncCatalogMcpResourceTemplates(db, CATALOG_APP_ID, [
		{
			name: "page-template",
			title: "Page template",
			uriTemplate: "docs://pages/{pageId}",
			...upstreamMetadata,
		},
	]);
	await syncCatalogMcpPrompts(db, CATALOG_APP_ID, [
		{ name: "summarize_page", title: "Summarize a page", ...upstreamMetadata },
	]);

	expect(await db.select().from(appCatalogMcpResources)).toMatchObject([
		{ uri: "docs://pages/home", title: "Home page", ...storedMetadata },
	]);
	expect(await db.select().from(appCatalogMcpResourceTemplates)).toMatchObject([
		{ name: "page-template", title: "Page template", ...storedMetadata },
	]);
	expect(await db.select().from(appCatalogMcpPrompts)).toMatchObject([
		{
			promptName: "summarize_page",
			title: "Summarize a page",
			...storedMetadata,
		},
	]);
});
