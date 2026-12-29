import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { MCP_EVENTS_EXTENSION } from "@tedix/api-contract/schemas/mcp-events";
import {
	getCatalogAppById,
	getCatalogAppBySlug,
} from "@tedix/db/queries/catalog/get-app";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { getCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import { getCatalogStoreListings } from "@tedix/db/queries/catalog/store-listings";
import * as vendorVariants from "@tedix/db/queries/catalog/vendor-variants";
import {
	apps,
	appCatalog,
	organizations,
} from "@tedix/db/schema-pg/tables/access";
import { appCatalogMcpTools } from "@tedix/db/schema-pg/tables/app-catalog";
import {
	createMigratedPostgres,
	testPostgresUrl,
} from "@tedix/db/test/test-postgres";
import { eq } from "drizzle-orm";
import { beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	CreateBaseAppFromCatalogError,
	createBaseAppFromCatalog,
} from "@tedix/db/queries/catalog/create-base-app";
import { connectMcpServer } from "../../../lib/mcp-client-scan";
import type { BaseContext } from "../../orpc";
import { listAppTools } from "../app-tool-reads";
import {
	getByIdWithToolsProcedure,
	getBySlugWithToolsProcedure,
} from "../apps-mcp-discovery";
import { listApps } from "../apps-read";
import { ensurePendingToolReviewApprovals } from "../../../services/tool-review-approvals";
import { listRoute } from "./catalog-browse";
import { getBySlugRoute } from "./catalog-detail";
import { createTenantOpenApiMcpAppProcedure } from "./catalog-governance-helpers";
import {
	deleteCatalogAppProcedure,
	mergeCatalogAppsProcedure,
	updateCatalogAppProcedure,
} from "./source-administration";
import { createFromEndpointCatalog } from "./source-import";
import {
	createBaseAppFromCatalogProcedure,
	reconcileCatalogAppProcedure,
} from "./source-reconciliation";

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
vi.mock("@tedix/auth/client", async (load) => ({
	...(await load<typeof import("@tedix/auth/client")>()),
	getManagementClient: vi.fn(() => ({})),
}));
vi.mock("@tedix/auth/connections", async (load) => ({
	...(await load<typeof import("@tedix/auth/connections")>()),
	fetchConnectionToken: vi.fn(async () => null),
	fetchTenantConnectionToken: vi.fn(async () => null),
}));

const organizationId = "00000000-0000-4000-8000-000000000001";

async function setup() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	const context = {
		db,
		env: {
			ENVIRONMENT: "test",
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: testPostgresUrl(),
		},
		organizationId,
		url: new URL("https://api.example.test/rpc/catalog"),
	} as BaseContext;
	const submit = createRouterClient(createFromEndpointCatalog, {
		context: { ...context, headers: serviceHeaders("catalog:manage") },
	});
	return { db, context, submit };
}

function serviceHeaders(scope: string) {
	return new Headers({
		"X-Service-Binding": "true",
		"X-Tedix-Tedi-Scopes": scope,
	});
}

it("creates an OpenAPI app with pending tools and cleans up if creation fails", async () => {
	const { db, context } = await setup();
	await db.insert(organizations).values({
		id: organizationId,
		name: "Fixture",
		slug: "fixture",
	});
	await db.insert(apps).values({
		id: crypto.randomUUID(),
		name: "Fixture gateway",
		slug: "fixture-unified",
		organizationId,
		metadata: { mcpConfig: { toolScopes: { pet_api: ["apps:read"] } } },
	});
	const fetchSpec = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
		Response.json({
			openapi: "3.0.3",
			info: { title: "Pet API", version: "1.0" },
			servers: [{ url: "/api/v3" }],
			paths: {
				"/pets": {
					get: {
						operationId: "listPets",
						responses: { "200": { description: "Pets" } },
					},
				},
			},
		}),
	);
	onTestFinished(() => fetchSpec.mockRestore());
	const queue = vi
		.fn()
		.mockRejectedValueOnce(new Error("Workflow unavailable"))
		.mockResolvedValueOnce({ id: "review-workflow" });
	const create = createRouterClient(createTenantOpenApiMcpAppProcedure, {
		context: {
			...context,
			headers: serviceHeaders("apps:write"),
			env: { ...context.env, OPENAPI_SYNC_WORKFLOW: { create: queue } },
		},
	});
	const input = {
		appSlug: "pet-api",
		name: "Pet API",
		targetAggregatorSlug: "fixture-unified",
		specUrl: "https://example.test/api/v3/openapi.json",
		dryRun: false,
	};

	await expect(create(input)).rejects.toThrow("Workflow unavailable");
	for (const slug of ["pet-api", "pet-api-fixture"]) {
		expect(await getAppBySlugForOrg(db, slug, organizationId)).toBeFalsy();
	}
	expect(await getCatalogAppBySlug(db, "pet-api")).toBeNull();
	expect(
		(await getAppBySlugForOrg(db, "fixture-unified", organizationId))?.metadata,
	).toMatchObject({
		mcpConfig: { aggregateApps: [], toolScopes: { pet_api: ["apps:read"] } },
	});

	const result = await create(input);
	const list = createRouterClient(listAppTools, {
		context: { ...context, headers: serviceHeaders("tools:read") },
	});
	const discovery = createRouterClient(getBySlugWithToolsProcedure, {
		context: { ...context, headers: serviceHeaders("apps:read") },
	});
	const readContext = { ...context, headers: serviceHeaders("apps:read") };
	const listInstalled = createRouterClient(listApps, { context: readContext });
	const loadApp = createRouterClient(getByIdWithToolsProcedure, {
		context: readContext,
	});
	expect(result.created).toMatchObject({
		catalogApp: true,
		baseApp: true,
		proxyApp: true,
	});
	const { data: installed } = await listInstalled({ limit: 100 });
	expect(
		installed.find((app) => app.id === result.proxyInstall.proxyApp.id),
	).toMatchObject({ openApiToolSourceAppId: result.baseApp.id });
	const proxy = await loadApp({ appId: result.proxyInstall.proxyApp.id! });
	expect(proxy.openApiToolSourceAppId).toBe(result.baseApp.id);
	expect(proxy.tools).toEqual([]);
	expect((await list({ appId: result.baseApp.id! })).data).toMatchObject([
		{ toolId: "list_pets", reviewState: "pending", enabled: false },
	]);
	expect((await discovery({ slug: "pet-api" })).tools).toEqual([]);
	expect(await getCatalogMcpTools(db, result.catalogApp.id!)).toEqual([]);
	expect(
		(await getAppBySlugForOrg(db, "pet-api", organizationId))?.metadata,
	).toMatchObject({
		mcpConfig: { openApiSync: { baseUrl: "https://example.test/api/v3" } },
	});
	expect(queue).toHaveBeenLastCalledWith({
		params: expect.objectContaining({
			appId: result.baseApp.id,
			reviewExistingTools: true,
		}),
	});

	const handler = new RPCHandler({
		create: createTenantOpenApiMcpAppProcedure,
		reconcile: reconcileCatalogAppProcedure,
	});
	fetchSpec.mockResolvedValueOnce(new Response(null, { status: 401 }));
	const { response: failedPreview } = await handler.handle(
		new Request("https://api.example.test/rpc/reconcile", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				json: { catalogAppId: result.catalogApp.id, dryRun: true },
			}),
		}),
		{
			prefix: "/rpc",
			context: { ...context, headers: serviceHeaders("catalog:manage") },
		},
	);
	expect(failedPreview?.status).toBe(400);
	await expect(failedPreview?.json()).resolves.toMatchObject({
		json: {
			code: "BAD_REQUEST",
			message: `Could not read the OpenAPI file at ${input.specUrl}: HTTP 401.`,
		},
	});

	for (const [upstream, message] of [
		[
			new Response(null, { status: 404 }),
			`Could not read the OpenAPI file at ${input.specUrl}: HTTP 404.`,
		],
		[
			Response.json({ available: 10 }),
			`The file at ${input.specUrl} did not contain an OpenAPI description.`,
		],
	] as const) {
		fetchSpec.mockResolvedValueOnce(upstream);
		const { response } = await handler.handle(
			new Request("https://api.example.test/rpc/create", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ json: { ...input, name: "Refused rename" } }),
			}),
			{
				prefix: "/rpc",
				context: { ...context, headers: serviceHeaders("apps:write") },
			},
		);
		expect(response?.status).toBe(400);
		await expect(response?.json()).resolves.toMatchObject({
			json: { code: "BAD_REQUEST", message },
		});
	}
	expect((await loadApp({ appId: result.baseApp.id! })).app?.name).toBe(
		input.name,
	);
	expect((await getCatalogAppBySlug(db, "pet-api"))?.name).toBe(input.name);
	expect(queue).toHaveBeenCalledTimes(2);
});

const publicListing = {
	slug: "example",
	name: "Example",
	connectorType: "MCP",
	lastSyncedAt: "2026-01-01T00:00:00.000Z",
	developerType: "THIRD_PARTY",
	reviewStatus: "RELEASED",
	mcpToolCount: 1,
} as const;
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
	const { db, submit } = await setup();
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
	const input = {
		name,
		website,
		definitions: { id: definitionId, tools: [tool], events: [event] },
	};
	const receipts = await Promise.all([submit(input), submit(input)]);
	expect(receipts.map(({ created }) => created).sort()).toEqual([false, true]);
	expect(receipts.map(({ catalogApp }) => catalogApp.id)).toEqual([
		definitionId,
		definitionId,
	]);
	expect(connectMcpServer).toHaveBeenCalledExactlyOnceWith(
		endpoint,
		expect.anything(),
	);
	expect(await getCatalogMcpTools(db, fromUrl.catalogApp.id)).toMatchObject([
		{ toolName: "list_invoices" },
	]);
	expect(await getCatalogAppById(db, definitionId)).toMatchObject({
		mcpEndpointNormalized: null,
		healthStatus: "unknown",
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
	const { db, submit } = await setup();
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

it("returns a fixed error when an endpoint import cannot resolve its connection", async () => {
	const { context } = await setup();
	const submit = createRouterClient(createFromEndpointCatalog, {
		context: {
			...context,
			env: {
				...context.env,
				DESCOPE_PROJECT_ID: "P-test",
				DESCOPE_MANAGEMENT_KEY: "fixture-key",
			},
			headers: serviceHeaders("catalog:manage"),
		},
	});

	await expect(
		submit({ mcpEndpointUrl: endpoint, connectionId: "fixture-connection" }),
	).rejects.toMatchObject({
		code: "NOT_FOUND",
		message: "No connection found. Store it via the connections API.",
	});
	expect(connectMcpServer).not.toHaveBeenCalled();
});

it("returns service unavailable when an endpoint import needs the management key", async () => {
	const { submit } = await setup();

	await expect(
		submit({ mcpEndpointUrl: endpoint, connectionId: "fixture-connection" }),
	).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	expect(connectMcpServer).not.toHaveBeenCalled();
});

it("never reports success for a mixed tool and event set from racing reimports", async () => {
	const { db, submit } = await setup();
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
	for (const outcome of outcomes) {
		if (outcome.status === "rejected")
			expect(outcome.reason).toMatchObject({ code: "CONFLICT" });
	}
	// Both callers can see a mixed snapshot and reject. A clean retry must
	// repair that snapshot and leave exactly the submitted definitions.
	if (outcomes.every(({ status }) => status === "rejected")) {
		await expect(
			submit({
				name,
				definitions: { id: definitionId, tools: [b], events: [eventB] },
			}),
		).resolves.toMatchObject({ toolsDiscovered: 1, eventsImported: 1 });
	}
	const [stored, tools] = await Promise.all([
		getCatalogAppById(db, definitionId),
		getCatalogMcpTools(db, definitionId, { includeRemoved: false }),
	]);
	const events =
		stored?.mcpMetadata?.capabilities?.extensions?.[MCP_EVENTS_EXTENSION];
	expect([
		{ tools: [a.name], events: { events: [event] } },
		{ tools: [b.name], events: { events: [eventB] } },
	]).toContainEqual({ tools: tools.map(({ toolName }) => toolName), events });
});

it("requires catalog access and opens tool review only for a real base app creation", async () => {
	const { db, context } = await setup();
	const app = {
		id: "00000000-0000-4000-8000-000000000010",
		slug: "example",
		name: "Example",
		organizationId,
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
		context: { ...context, headers: serviceHeaders("catalog:manage") },
	});
	const input = { catalogAppId: definitionId, organizationId };
	const readOnly = createRouterClient(createBaseAppFromCatalogProcedure, {
		context: { ...context, headers: serviceHeaders("apps:read") },
	});
	await expect(readOnly({ ...input, dryRun: false })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	expect(createBaseAppFromCatalog).not.toHaveBeenCalled();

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
	const { db, context } = await setup();
	await db.insert(appCatalog).values({ ...publicListing, id: "catalog-page" });
	const list = (organizationId: string, scope: string) =>
		createRouterClient(listRoute, {
			context: {
				...context,
				organizationId,
				headers: serviceHeaders(scope),
			},
		});
	const otherOrg = "00000000-0000-4000-8000-000000000003";
	const page = await list(organizationId, "apps:read")({});
	expect(page).toMatchObject({
		apps: [{ id: "catalog-page", installability: { state: "needs_base_app" } }],
		total: 1,
	});
	await expect(list(otherOrg, "apps:read")({})).resolves.toEqual(page);
	await expect(list(otherOrg, "tedis:read")({})).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
});

it("reuses public catalog details only after the request passes authorization", async () => {
	const { db, context } = await setup();
	const timestamp = publicListing.lastSyncedAt;
	await db.insert(appCatalog).values([
		{
			...publicListing,
			id: "catalog-public",
			vendorKey: "example.test|example",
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
	]);

	const entries = new Map<string, Response>();
	vi.stubGlobal("caches", {
		default: {
			match: async (request: Request) => entries.get(request.url)?.clone(),
			put: async (request: Request, response: Response) => {
				entries.set(request.url, response);
			},
		},
	});
	onTestFinished(() => vi.unstubAllGlobals());
	const pending: Promise<unknown>[] = [];
	const cacheContext = {
		...context,
		env: {
			...context.env,
			CF_VERSION_METADATA: { id: "test-version" },
		},
		waitUntil: (promise: Promise<unknown>) => pending.push(promise),
	} as BaseContext;
	const headers = serviceHeaders("apps:read");
	const get = createRouterClient(getBySlugRoute, {
		context: { ...cacheContext, headers },
	});
	const listVariants = vi.spyOn(vendorVariants, "listCatalogVendorVariants");
	onTestFinished(() => listVariants.mockRestore());
	listVariants.mockRejectedValueOnce(new Error("Fixture database unavailable"));
	const partial = await get({ slug: "example" });
	expect(partial).toMatchObject({
		tools: [{ toolName: "list_examples" }],
	});
	expect(partial).not.toHaveProperty("variants");
	expect(partial).not.toHaveProperty("canonicalSlug");
	expect(entries.size).toBe(0);

	const fresh = await get({ slug: "example" });
	await Promise.all(pending);
	expect(fresh).toMatchObject({
		installability: { state: "installable" },
		variants: [],
	});

	const anonymous = createRouterClient(getBySlugRoute, {
		context: { ...cacheContext, headers: new Headers() },
	});
	await expect(anonymous({ slug: "example" })).rejects.toMatchObject({
		code: "UNAUTHORIZED",
	});

	await expect(get({ slug: "unlisted" })).resolves.toMatchObject({
		id: "catalog-unlisted",
	});
	await expect(get({ slug: "missing" })).resolves.toBeNull();
	await Promise.all(pending);
	expect(entries.size).toBe(1);

	// Drop the database path to prove the second public read uses the cache.
	const cached = createRouterClient(getBySlugRoute, {
		context: {
			...cacheContext,
			db: {} as BaseContext["db"],
			headers,
		},
	});
	await expect(cached({ slug: "example" })).resolves.toEqual(fresh);
});

it("clears the stored MCP endpoint identity when updateApp clears the base URL", async () => {
	const { db, context } = await setup();
	await db.insert(appCatalog).values({
		...publicListing,
		id: definitionId,
		baseUrl: endpoint,
		mcpEndpointNormalized: endpoint,
		mcpEndpointHash: "previous-hash",
	});
	const update = createRouterClient(updateCatalogAppProcedure, {
		context: { ...context, headers: serviceHeaders("catalog:manage") },
	});

	await update({ id: definitionId, baseUrl: null });

	expect(await getCatalogAppById(db, definitionId)).toMatchObject({
		baseUrl: null,
		mcpEndpointNormalized: null,
		mcpEndpointHash: null,
	});
});

it("lists a released app that was never reviewed and hides its unprepared twin", async () => {
	const { db, context } = await setup();
	const vendor = {
		website,
		vendorKey: "example.test|example",
		isDiscoverable: true,
		status: "ENABLED" as const,
	};
	await db.insert(appCatalog).values([
		{ ...publicListing, ...vendor, id: definitionId, reviewStatus: null },
		{ ...publicListing, ...vendor, id: "twin", slug: "example-2" },
	]);
	await db
		.insert(organizations)
		.values({ id: organizationId, name: "Platform", slug: "platform" });
	await db.insert(apps).values({
		id: "base-app",
		organizationId,
		name: "Example",
		slug: "example",
		catalogAppId: definitionId,
	});
	const update = createRouterClient(updateCatalogAppProcedure, {
		context: { ...context, headers: serviceHeaders("catalog:manage") },
	});

	await update({ id: definitionId, reviewStatus: "RELEASED" });

	const rows = await db
		.select({ id: appCatalog.id, hidden: appCatalog.exploreShadowed })
		.from(appCatalog)
		.where(eq(appCatalog.reviewStatus, "RELEASED"));
	expect(rows.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
		[
			{ id: definitionId, hidden: false },
			{ id: "twin", hidden: true },
		].sort((a, b) => a.id.localeCompare(b.id)),
	);
});

it("returns NOT_FOUND when the target catalog app is missing", async () => {
	const { db, context } = await setup();
	await db.insert(appCatalog).values({
		...publicListing,
		id: definitionId,
	});
	const merge = createRouterClient(mergeCatalogAppsProcedure, {
		context: { ...context, headers: serviceHeaders("catalog:manage") },
	});

	await expect(
		merge({ fromCatalogAppId: definitionId, intoCatalogAppId: organizationId }),
	).rejects.toMatchObject({
		code: "NOT_FOUND",
		message: `Target catalog app not found: ${organizationId}`,
	});
});

it("returns a generic 500 when a catalog merge lookup fails", async () => {
	const { db, context } = await setup();
	const query = vi.spyOn(db, "select").mockImplementationOnce(() => {
		throw new Error("internal database failure");
	});
	onTestFinished(() => {
		query.mockRestore();
	});
	const handler = new RPCHandler({ merge: mergeCatalogAppsProcedure });
	const { response } = await handler.handle(
		new Request("https://api.example.test/rpc/merge", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				json: {
					fromCatalogAppId: definitionId,
					intoCatalogAppId: organizationId,
				},
			}),
		}),
		{
			prefix: "/rpc",
			context: { ...context, headers: serviceHeaders("catalog:manage") },
		},
	);

	expect(query).toHaveBeenCalledOnce();
	expect(response?.status).toBe(500);
	await expect(response?.json()).resolves.toMatchObject({
		json: { code: "INTERNAL_SERVER_ERROR", message: "Internal Server Error" },
	});
});

it("removes a deleted catalog app from the search index", async () => {
	const { db, context } = await setup();
	await db.insert(appCatalog).values({
		...publicListing,
		id: definitionId,
	});
	const itemKey = `catalog:${definitionId}.txt`;
	const list = vi.fn(async () => ({
		result: [{ id: "search-item", key: itemKey, status: "completed" }],
	}));
	const deleteItem = vi.fn(async () => {});
	const get = vi.fn(() => ({ items: { list, delete: deleteItem } }));
	const deleteApp = createRouterClient(deleteCatalogAppProcedure, {
		context: {
			...context,
			env: { ...context.env, AI_SEARCH: { get } } as BaseContext["env"],
			headers: serviceHeaders("catalog:manage"),
		},
	});

	await expect(deleteApp({ id: definitionId })).resolves.toMatchObject({
		success: true,
		id: definitionId,
	});
	expect(await getCatalogAppById(db, definitionId)).toBeNull();
	expect(get).toHaveBeenCalledExactlyOnceWith("catalog");
	expect(list).toHaveBeenCalledExactlyOnceWith({
		search: itemKey,
		per_page: 1,
	});
	expect(deleteItem).toHaveBeenCalledExactlyOnceWith("search-item");
});
