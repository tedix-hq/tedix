import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { MCP_EVENTS_EXTENSION } from "@tedix/api-contract/schemas/app-mcp-config";
import { createDbClient } from "@tedix/db/client";
import { getCatalogAppById } from "@tedix/db/queries/catalog/get-app";
import { getCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import { getCatalogStoreListings } from "@tedix/db/queries/catalog/store-listings";
import * as vendorVariants from "@tedix/db/queries/catalog/vendor-variants";
import { apps } from "@tedix/db/schema/apps";
import {
	appCatalog,
	appCatalogBrowseTotals,
	appCatalogStoreListings,
} from "@tedix/db/schema/catalog";
import {
	appCatalogMcpPrompts,
	appCatalogMcpResources,
	appCatalogMcpResourceTemplates,
	appCatalogMcpSkills,
	appCatalogMcpTools,
} from "@tedix/db/schema/catalog-mcp";
import {
	appCatalogChanges,
	appCatalogHealthHistory,
} from "@tedix/db/schema/catalog-sync";
import { organizations } from "@tedix/db/schema/organizations";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	CreateBaseAppFromCatalogError,
	createBaseAppFromCatalog,
} from "@tedix/db/queries/catalog/create-base-app";
import { connectMcpServer } from "../../../lib/mcp-client-scan";
import type { BaseContext } from "../../orpc";
import { ensurePendingToolReviewApprovals } from "../../../services/tool-review-approvals";
import { listRoute } from "./catalog-browse";
import { getBySlugRoute } from "./catalog-detail";
import { createFromEndpointCatalog } from "./source-import";
import { createBaseAppFromCatalogProcedure } from "./source-reconciliation";

vi.mock("../../../lib/mcp-client-scan", async (load) => ({
	...(await load<typeof import("../../../lib/mcp-client-scan")>()),
	connectMcpServer: vi.fn(),
}));

vi.mock("@tedix/db/queries/catalog/create-base-app", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/catalog/create-base-app")>()),
	createBaseAppFromCatalog: vi.fn(),
}));
vi.mock("../../../services/tool-review-approvals", () => ({
	ensurePendingToolReviewApprovals: vi.fn(),
}));

function setup({ detail = false } = {}) {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(
		schemaDdl(
			appCatalog,
			appCatalogStoreListings,
			appCatalogChanges,
			appCatalogMcpTools,
			appCatalogMcpResources,
			appCatalogMcpResourceTemplates,
			appCatalogMcpPrompts,
			appCatalogHealthHistory,
			...(detail
				? [organizations, apps, appCatalogBrowseTotals, appCatalogMcpSkills]
				: []),
		),
	);
	const binding = createD1Facade(sqlite);
	const db = createDbClient(binding);
	const submit = createRouterClient(createFromEndpointCatalog, {
		context: {
			db,
			env: {
				ENVIRONMENT: "test",
				TEDIX_FLEET_AUTHORITY_MODE: "co-located",
				DB: binding,
			},
			organizationId: "00000000-0000-4000-8000-000000000001",
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Tedi-Scopes": "catalog:manage",
			}),
			url: new URL("https://api.example.test/rpc/catalog/createFromEndpoint"),
		} as BaseContext,
	});
	return { db, binding, submit };
}

const endpoint = "https://mcp.example.test/mcp";
const name = "Example MCP App";
const website = "https://example.test";
const tool = {
	name: "get_invoice",
	inputSchema: {
		type: "object" as const,
		properties: { id: { type: "string" } },
	},
	outputSchema: {
		type: "object" as const,
		properties: { total: { type: "number" } },
	},
	annotations: { readOnlyHint: true },
};
const event = {
	name: "invoice.created",
	delivery: ["poll" as const],
	payloadSchema: tool.outputSchema,
};
const definitionId = "00000000-0000-4000-8000-000000000002";

beforeEach(() => {
	vi.mocked(connectMcpServer).mockReset();
});

it("keeps supplied definitions on a separate listing from a matching URL import", async () => {
	const { db, submit } = setup();
	vi.mocked(connectMcpServer).mockResolvedValue({
		success: true,
		requiresAuth: false,
		transport: "streamable-http",
		connectTimeMs: 42,
		totalTimeMs: 50,
		serverInfo: {
			name,
			tools: [{ ...tool, name: "list_invoices" }],
			resources: [],
			resourceTemplates: [],
			prompts: [],
			skills: [],
			listsTruncated: {
				tools: false,
				resources: false,
				resourceTemplates: false,
				prompts: false,
				skills: false,
			},
		},
	});
	const fromUrl = await submit({ mcpEndpointUrl: endpoint, website });
	expect(fromUrl).toMatchObject({
		catalogApp: { mcpEndpointNormalized: endpoint },
		created: true,
		toolsDiscovered: 1,
		healthStatus: "healthy",
		transport: "streamable-http",
		connectTimeMs: 42,
	});
	expect(await getCatalogMcpTools(db, fromUrl.catalogApp.id)).toMatchObject([
		{ toolName: "list_invoices" },
	]);

	const input = {
		name,
		website,
		definitions: { id: definitionId, tools: [tool], events: [event] },
	};
	const receipts = await Promise.all([submit(input), submit(input)]);
	expect(receipts.map(({ created }) => created).sort()).toEqual([false, true]);
	for (const result of receipts) {
		expect(result).toMatchObject({
			catalogApp: { id: definitionId, mcpEndpointNormalized: null },
			toolsDiscovered: 1,
			eventsImported: 1,
			healthStatus: "unknown",
			transport: null,
			connectTimeMs: null,
		});
	}
	expect(connectMcpServer).toHaveBeenCalledExactlyOnceWith(
		endpoint,
		expect.anything(),
	);
	expect(await getCatalogAppById(db, definitionId)).toMatchObject({
		baseUrl: null,
		mcpEndpointNormalized: null,
		mcpEndpointHash: null,
		healthData: null,
		mcpMetadata: {
			capabilities: {
				extensions: { [MCP_EVENTS_EXTENSION]: { events: [event] } },
			},
		},
	});
	expect(await getCatalogStoreListings(db, definitionId)).toMatchObject([
		{
			sourceAppId: definitionId,
			storeUrl: null,
			rawData: { definitionImport: true },
		},
	]);
	expect(await getCatalogMcpTools(db, definitionId)).toMatchObject([
		{
			toolName: tool.name,
			inputSchema: tool.inputSchema,
			outputSchema: tool.outputSchema,
		},
	]);
});

it("rejects a request containing both an upstream URL and definitions", async () => {
	const { db, submit } = setup();
	await expect(
		submit({
			name,
			mcpEndpointUrl: endpoint,
			definitions: { id: definitionId, events: [event] },
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(connectMcpServer).not.toHaveBeenCalled();
	expect(await getCatalogAppById(db, definitionId)).toBeNull();
});

it("never reports success for a mixed tool and event set from racing reimports", async () => {
	const { db, submit } = setup();
	const a = { ...tool, name: "get_alpha" };
	const b = { ...tool, name: "get_beta" };
	const eventB = { ...event, name: "created.beta" };
	const outcomes = await Promise.allSettled([
		submit({
			name,
			definitions: { id: definitionId, tools: [a], events: [event] },
		}),
		submit({
			name,
			definitions: { id: definitionId, tools: [b], events: [eventB] },
		}),
	]);
	const tools = (await getCatalogMcpTools(db, definitionId)).map(
		(t) => t.toolName,
	);
	const stored = await getCatalogAppById(db, definitionId);
	const extension = stored?.mcpMetadata?.capabilities?.extensions?.[
		MCP_EVENTS_EXTENSION
	] as { events?: unknown } | undefined;
	const events = JSON.stringify(extension?.events);
	const consistent =
		(tools.join() === "get_alpha" && events === JSON.stringify([event])) ||
		(tools.join() === "get_beta" && events === JSON.stringify([eventB]));
	if (outcomes.every((o) => o.status === "fulfilled"))
		expect(consistent).toBe(true);
	expect(outcomes.some((o) => o.status === "fulfilled")).toBe(true);
});

it("opens tool review for a new base app only when not a dry run", async () => {
	const { db, binding } = setup();
	const app = {
		id: "00000000-0000-4000-8000-000000000010",
		slug: "example",
		name: "Example",
		organizationId: "00000000-0000-4000-8000-000000000001",
	};
	vi.mocked(createBaseAppFromCatalog).mockResolvedValue({
		app,
		created: true,
		sync: {
			catalogAppId: definitionId,
			catalogAppName: "Example",
			appId: app.id,
			appName: app.name,
			mcpServerUrl: endpoint,
			dryRun: false,
			results: [],
			summary: "",
		},
	} as never);
	const create = createRouterClient(createBaseAppFromCatalogProcedure, {
		context: {
			db,
			env: {
				ENVIRONMENT: "test",
				TEDIX_FLEET_AUTHORITY_MODE: "co-located",
				DB: binding,
			},
			organizationId: app.organizationId,
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Tedi-Scopes": "catalog:manage",
			}),
			url: new URL("https://api.example.test/rpc/catalog/createBaseApp"),
		} as BaseContext,
	});
	const input = {
		catalogAppId: definitionId,
		organizationId: app.organizationId,
	};
	await create({ ...input, dryRun: true });
	expect(ensurePendingToolReviewApprovals).not.toHaveBeenCalled();
	await create({ ...input, dryRun: false });
	expect(ensurePendingToolReviewApprovals).toHaveBeenCalledWith(db, {
		organizationId: app.organizationId,
		appId: app.id,
		appName: app.name,
	});
	vi.mocked(createBaseAppFromCatalog).mockRejectedValueOnce(
		new CreateBaseAppFromCatalogError(
			"BAD_REQUEST",
			'Catalog app "Example" has no MCP endpoint',
		),
	);
	await expect(create({ ...input, dryRun: true })).rejects.toMatchObject({
		code: "BAD_REQUEST",
		message: 'Catalog app "Example" has no MCP endpoint',
	});
});

it("returns the same public catalog page for authorized organizations", async () => {
	const { db, binding } = setup({ detail: true });
	await db.insert(appCatalog).values({
		id: "catalog-page",
		slug: "example",
		name: "Example",
		connectorType: "MCP",
		lastSyncedAt: "2026-01-01",
		developerType: "THIRD_PARTY",
		reviewStatus: "RELEASED",
		mcpToolCount: 1,
	});
	await db.insert(appCatalogBrowseTotals).values({
		id: "public",
		total: 1,
		exploreTotal: 1,
	});
	const list = (organizationId: string, scope: string) =>
		createRouterClient(listRoute, {
			context: {
				db,
				env: {
					ENVIRONMENT: "test",
					TEDIX_FLEET_AUTHORITY_MODE: "co-located",
					DB: binding,
				},
				organizationId,
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Tedi-Scopes": scope,
				}),
				url: new URL("https://api.example.test/rpc/catalog/list"),
			} as BaseContext,
		});
	const firstOrg = "00000000-0000-4000-8000-000000000001";
	const otherOrg = "00000000-0000-4000-8000-000000000002";
	const page = await list(firstOrg, "apps:read")({});
	expect(page).toMatchObject({
		apps: [{ id: "catalog-page", installability: { state: "needs_base_app" } }],
		total: 1,
		pagination: { limit: 50, offset: 0, hasMore: false },
	});
	await expect(list(otherOrg, "apps:read")({})).resolves.toEqual(page);
	await expect(list(otherOrg, "tedis:read")({})).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
});

it("reuses public catalog details only after the request passes authorization", async () => {
	const { db, binding } = setup({ detail: true });
	const timestamp = "2026-01-01T00:00:00.000Z";
	await db.insert(appCatalog).values([
		{
			id: "catalog-public",
			slug: "example",
			name: "Example",
			connectorType: "MCP",
			lastSyncedAt: timestamp,
			developerType: "THIRD_PARTY",
			reviewStatus: "RELEASED",
			vendorKey: "example.test|example",
			mcpToolCount: 1,
		},
		{
			id: "catalog-unlisted",
			slug: "unlisted",
			name: "Unlisted",
			connectorType: "MCP",
			lastSyncedAt: timestamp,
			isDiscoverable: false,
		},
	]);
	await db.insert(appCatalogMcpTools).values({
		id: "example-tool",
		catalogAppId: "catalog-public",
		toolName: "list_examples",
		detectedAt: timestamp,
		lastSeenAt: timestamp,
	});
	const linkedApp = {
		organizationId: "fixture-org",
		catalogAppId: "catalog-public",
	};
	await db.insert(organizations).values({
		id: linkedApp.organizationId,
		name: "Fixture",
		slug: "fixture",
	});
	await db.insert(apps).values([
		{
			...linkedApp,
			id: "fork",
			slug: "fork",
			name: "Fork",
			sourceAppId: "base",
			createdAt: "2025-01-01",
			metadata: { mcpConfig: { aggregateApps: [{ slug: "upstream" }] } },
		},
		{
			...linkedApp,
			id: "base",
			slug: "base",
			name: "Base",
			createdAt: timestamp,
		},
		{
			...linkedApp,
			id: "later-proxy",
			slug: "later-proxy",
			name: "Later proxy",
			createdAt: "2026-02-01",
			metadata: { mcpConfig: { aggregateApps: [{ slug: "upstream" }] } },
		},
	]);

	const entries = new Map<string, Response>();
	const put = vi.fn(async (request: Request, response: Response) => {
		entries.set(request.url, response);
	});
	const match = vi.fn(async (request: Request) =>
		entries.get(request.url)?.clone(),
	);
	vi.stubGlobal("caches", { default: { match, put } });
	onTestFinished(() => vi.unstubAllGlobals());
	const pending: Promise<unknown>[] = [];
	const context = {
		db,
		env: {
			ENVIRONMENT: "test",
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			DB: binding,
			CF_VERSION_METADATA: { id: "test-version" },
		},
		url: new URL("https://api.example.test/rpc/catalog/getBySlug"),
		waitUntil: (promise: Promise<unknown>) => pending.push(promise),
	} as BaseContext;
	const headers = new Headers({
		"X-Service-Binding": "true",
		"X-Tedix-Tedi-Scopes": "apps:read",
	});
	const get = createRouterClient(getBySlugRoute, {
		context: {
			...context,
			headers,
		},
	});
	const listVariants = vi.spyOn(vendorVariants, "listCatalogVendorVariants");
	onTestFinished(() => listVariants.mockRestore());
	listVariants.mockRejectedValueOnce(new Error("Fixture database unavailable"));
	const partial = await get({ slug: "example" });
	expect(partial).toMatchObject({
		id: "catalog-public",
		tools: [{ toolName: "list_examples" }],
	});
	expect(partial).not.toHaveProperty("variants");
	expect(partial).not.toHaveProperty("canonicalSlug");
	expect(put).not.toHaveBeenCalled();

	const fresh = await get({ slug: "example" });
	await Promise.all(pending);
	expect(fresh).toMatchObject({
		id: "catalog-public",
		tools: [{ toolName: "list_examples" }],
		installability: { state: "installable" },
		variants: [],
		canonicalSlug: null,
	});
	expect(put).toHaveBeenCalledTimes(1);
	expect(put.mock.calls[0]?.[1].headers.get("Cache-Control")).toBe(
		"public, max-age=60",
	);

	const anonymous = createRouterClient(getBySlugRoute, {
		context: { ...context, headers: new Headers() },
	});
	await expect(anonymous({ slug: "example" })).rejects.toMatchObject({
		code: "UNAUTHORIZED",
	});
	expect(match).toHaveBeenCalledTimes(2);

	await expect(get({ slug: "unlisted" })).resolves.toMatchObject({
		id: "catalog-unlisted",
	});
	await expect(get({ slug: "missing" })).resolves.toBeNull();
	expect(put).toHaveBeenCalledTimes(1);

	// Drop the database path to prove the second public read uses the cache.
	const cached = createRouterClient(getBySlugRoute, {
		context: {
			...context,
			db: {} as BaseContext["db"],
			headers,
		},
	});
	await expect(cached({ slug: "example" })).resolves.toEqual(fresh);
});
