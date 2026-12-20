import { and, eq, isNull } from "drizzle-orm";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { appCatalog as schemaAppCatalog } from "../../schema/catalog";
import {
	appCatalogMcpPrompts as schemaPrompts,
	appCatalogMcpResources as schemaResources,
	appCatalogMcpResourceTemplates as schemaResourceTemplates,
	appCatalogMcpTools as schemaTools,
} from "../../schema/catalog-mcp";
import { apps as schemaApps } from "../../schema/apps";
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
import { getLatestDriftReports, saveDriftReport } from "./drift-reports";
import { checkUpstreamDrift } from "./upstream-drift";

const CATALOG_APP_ID = "catalog-dataforseo";

async function setup() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	const batch = vi.spyOn(db, "batch");
	return {
		db,
		engine,
		batchCalls: () => batch.mock.calls.length,
		appCatalog: coreTable(db, schemaAppCatalog),
		appCatalogMcpTools: coreTable(db, schemaTools),
		appCatalogMcpResources: coreTable(db, schemaResources),
		appCatalogMcpResourceTemplates: coreTable(db, schemaResourceTemplates),
		appCatalogMcpPrompts: coreTable(db, schemaPrompts),
		apps: coreTable(db, schemaApps),
	};
}

it("pages through enabled upstream catalog entries once regardless of install count", async () => {
	const { db, engine, appCatalog, apps } = await setup();
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org')",
	);
	const catalog = {
		name: "Example",
		connectorType: "MCP" as const,
		toolSource: "upstream_mcp" as const,
		status: "ENABLED" as const,
		lastSyncedAt: "2026-09-20T00:00:00.000Z",
		mcpEndpointNormalized: "https://example.test/mcp",
	};
	await db.insert(appCatalog).values([
		{ ...catalog, id: "a", slug: "a" },
		{ ...catalog, id: "b", slug: "b" },
		{ ...catalog, id: "c", slug: "c" },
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
	const { db, appCatalog } = await setup();
	await db.insert(appCatalog).values({
		id: CATALOG_APP_ID,
		name: "Search",
		slug: "search",
		connectorType: "MCP",
		toolSource: "upstream_mcp",
		mcpEndpointNormalized: "https://example.test/mcp",
		lastSyncedAt: "2026-09-20T00:00:00.000Z",
	});
	await syncCatalogMcpTools(db, CATALOG_APP_ID, [
		{ name: "search_pages" },
		{ name: "get_page" },
	]);
	await saveDriftReport(db, {
		catalogAppId: CATALOG_APP_ID,
		catalogAppName: "Search",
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
	expect(tools.map(({ removedAt }) => removedAt)).toEqual([null, null]);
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
	const { db, appCatalog, appCatalogMcpTools } = await setup();
	await db.insert(appCatalog).values({
		id: CATALOG_APP_ID,
		name: "Search",
		slug: "search",
		connectorType: "MCP",
		toolSource: "upstream_mcp",
		mcpEndpointNormalized: "https://example.test/mcp",
		lastSyncedAt: "2026-09-20T00:00:00.000Z",
	});
	await syncCatalogMcpTools(db, CATALOG_APP_ID, [
		{ name: "search_pages", description: "Search", title: "Search" },
		{ name: "get_page", description: "Read a page" },
		{ name: "old_tool" },
	]);
	const [returning] = await db
		.update(appCatalogMcpTools)
		.set({ removedAt: "2026-09-20T00:00:00.000Z" })
		.where(eq(appCatalogMcpTools.toolName, "get_page"))
		.returning();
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
			{
				toolName: "search_pages",
				driftType: "schema_changed",
				upstreamOutputSchema: outputSchema,
			},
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
		const { db, appCatalog, appCatalogMcpTools } = await setup();
		await db.insert(appCatalog).values({
			id: CATALOG_APP_ID,
			name: "Search",
			slug: "search",
			connectorType: "MCP",
			lastSyncedAt: "2026-09-20T00:00:00.000Z",
		});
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
		expect(
			result.drifts.filter((drift) => drift.driftType === "schema_changed"),
		).toMatchObject([
			{ toolName: "search_pages", upstreamOutputSchema: after },
		]);
		const [stored] = await db.select().from(appCatalogMcpTools);
		expect(stored?.outputSchema).toEqual(after);
		expect(
			(await syncCatalogMcpTools(db, CATALOG_APP_ID, liveTools)).drifts,
		).toEqual([]);
	});

	it("reconciles write labels through full and partial inventories", async () => {
		const { db, appCatalog } = await setup();
		await db.insert(appCatalog).values({
			id: CATALOG_APP_ID,
			name: "Docs",
			slug: "docs",
			connectorType: "MCP",
			lastSyncedAt: "2026-09-20T00:00:00.000Z",
			hasWrites: false,
		});
		const read = { name: "list_pages", annotations: { readOnlyHint: true } };
		const write = { name: "publish", annotations: { readOnlyHint: false } };
		const label = async () =>
			(await db.select({ hasWrites: appCatalog.hasWrites }).from(appCatalog))[0]
				?.hasWrites;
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
		const { db, appCatalog, appCatalogMcpTools } = await setup();
		await db.insert(appCatalog).values({
			id: CATALOG_APP_ID,
			name: "Slides",
			slug: "slides",
			connectorType: "MCP",
			lastSyncedAt: "2026-09-20T00:00:00.000Z",
		});
		const tool = {
			name: "render_deck",
			annotations: {
				title: "Render deck",
				readOnlyHint: false,
				cost: { usd: 0.02, unit: "call", note: "per render" },
				"x-openai-isConsequential": true,
			},
			_meta: { audience: ["user"] },
		};
		await syncCatalogMcpTools(db, CATALOG_APP_ID, [
			tool as Parameters<typeof syncCatalogMcpTools>[2][number],
		]);
		const [row] = await db
			.select({
				annotations: appCatalogMcpTools.annotations,
				meta: appCatalogMcpTools.meta,
			})
			.from(appCatalogMcpTools);
		expect(row).toEqual({
			annotations: { title: "Render deck", readOnlyHint: false },
			meta: {
				audience: ["user"],
				"tedix/upstreamAnnotations": {
					cost: { usd: 0.02, unit: "call", note: "per render" },
					"x-openai-isConsequential": true,
				},
			},
		});
	});

	it("repairs a stale positive count with no snapshot rows, only in apply mode", async () => {
		const { db, appCatalog } = await setup();
		await db.insert(appCatalog).values({
			id: CATALOG_APP_ID,
			name: "Empty snapshot",
			slug: "empty-snapshot",
			status: "ENABLED",
			toolSource: "upstream_mcp",
			connectorType: "MCP",
			mcpToolCount: 25,
			lastSyncedAt: "2026-09-05T00:00:00.000Z",
		});
		const options = { catalogAppId: CATALOG_APP_ID };
		const dry = await checkCatalogIntegrity(db, options);
		expect(
			dry.issues.some((issue) => issue.code === "tool_count_mismatch"),
		).toBe(true);
		expect(dry.repaired.toolCounts).toBe(0);
		const [before] = await db
			.select({ count: appCatalog.mcpToolCount })
			.from(appCatalog);
		expect(before?.count).toBe(25);
		const applied = await checkCatalogIntegrity(db, {
			...options,
			apply: true,
		});
		expect(applied.repaired.toolCounts).toBe(1);
		expect(
			applied.issues.some((issue) => issue.code === "tool_count_mismatch"),
		).toBe(false);
		const [after] = await db
			.select({ count: appCatalog.mcpToolCount })
			.from(appCatalog);
		expect(after?.count).toBe(0);
		expect(
			(await checkCatalogIntegrity(db, { ...options, apply: true })).repaired
				.toolCounts,
		).toBe(0);
	});
	it("batches a large official MCP inventory into one round trip", async () => {
		const { db, appCatalog, appCatalogMcpTools, batchCalls } = await setup();
		await db.insert(appCatalog).values({
			id: CATALOG_APP_ID,
			name: "DataForSEO",
			slug: "dataforseo",
			toolSource: "upstream_mcp",
			connectorType: "MCP",
			lastSyncedAt: "2026-08-02T00:00:00.000Z",
		});

		const tools = Array.from({ length: 89 }, (_, index) => ({
			name: `dataforseo_tool_${index}`,
			description: `DataForSEO tool ${index}`,
			inputSchema: {
				type: "object" as const,
				properties: { keyword: { type: "string" } },
			},
			execution: {
				taskSupport: "forbidden" as const,
			},
		}));

		const result = await syncCatalogMcpTools(db, CATALOG_APP_ID, tools);

		expect(result).toMatchObject({ added: 89, updated: 0, removed: 0 });
		expect(batchCalls()).toBe(1);
		expect(
			await db.$count(
				appCatalogMcpTools,
				and(
					eq(appCatalogMcpTools.catalogAppId, CATALOG_APP_ID),
					isNull(appCatalogMcpTools.removedAt),
				),
			),
		).toBe(89);

		const [catalogApp] = await db
			.select({ mcpToolCount: appCatalog.mcpToolCount })
			.from(appCatalog)
			.where(eq(appCatalog.id, CATALOG_APP_ID));
		expect(catalogApp?.mcpToolCount).toBe(89);
	});
});

describe("catalog MCP metadata sync", () => {
	it("preserves resource, resource template, and prompt metadata", async () => {
		const {
			db,
			appCatalog,
			appCatalogMcpResources,
			appCatalogMcpResourceTemplates,
			appCatalogMcpPrompts,
		} = await setup();
		await db.insert(appCatalog).values({
			id: CATALOG_APP_ID,
			name: "Docs",
			slug: "docs",
			connectorType: "MCP",
			lastSyncedAt: "2026-09-20T00:00:00.000Z",
		});
		const icon = { src: "https://example.test/icon.svg", sizes: ["48x48"] };
		const annotations = {
			audience: ["assistant" as const],
			priority: 0.7,
			lastModified: "2026-09-22T10:00:00Z",
		};
		const meta = { "vendor.example/extension": { enabled: true } };

		await syncCatalogMcpResources(db, CATALOG_APP_ID, [
			{
				uri: "docs://pages/home",
				title: "Home page",
				icons: [icon],
				annotations,
				_meta: meta,
			},
		]);
		await syncCatalogMcpResourceTemplates(db, CATALOG_APP_ID, [
			{
				name: "page-template",
				title: "Page template",
				uriTemplate: "docs://pages/{pageId}",
				description: "Read a page",
				mimeType: "text/markdown",
				icons: [icon],
				annotations,
				_meta: meta,
			},
		]);
		await syncCatalogMcpPrompts(db, CATALOG_APP_ID, [
			{
				name: "summarize_page",
				title: "Summarize a page",
				description: "Summarize the requested page",
				arguments: [{ name: "pageId", description: "Page id", required: true }],
				icons: [icon],
				annotations,
				_meta: meta,
			},
		]);

		expect(await db.select().from(appCatalogMcpResources)).toMatchObject([
			{
				uri: "docs://pages/home",
				title: "Home page",
				icons: [icon],
				annotations,
				meta,
			},
		]);
		expect(
			await db.select().from(appCatalogMcpResourceTemplates),
		).toMatchObject([
			{
				name: "page-template",
				title: "Page template",
				icons: [icon],
				annotations,
				meta,
			},
		]);
		expect(await db.select().from(appCatalogMcpPrompts)).toMatchObject([
			{
				promptName: "summarize_page",
				title: "Summarize a page",
				icons: [icon],
				annotations,
				meta,
			},
		]);
	});
});
