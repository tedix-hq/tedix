import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

/**
 * The aggregate rebuild must resolve its entries in one upstream call, not one
 * per app.
 *
 * Every apps/api invocation costs seconds of CPU on a cold isolate (the
 * `worker-app` module graph is evaluated per isolate), so N concurrent
 * `getBySlugWithTools` calls produce N cold isolates, mostly timed-out entries,
 * and a `degraded` surface with a fraction of the expected tools.
 *
 * These tests pin the call SHAPE, which is the thing that regressed — plus the
 * fail-open behaviour that makes the optimisation safe.
 */

const { getApiClient, getByDomain, getBySlugWithTools, getBySlugsWithTools } =
	vi.hoisted(() => {
		const getByDomain = vi.fn();
		const getBySlugWithTools = vi.fn();
		const getBySlugsWithTools = vi.fn();
		return {
			getByDomain,
			getBySlugWithTools,
			getBySlugsWithTools,
			getApiClient: vi.fn(() => ({
				osTenant: {
					personalAgentSession: vi.fn(async () => ({
						status: "not_configured",
					})),
				},
				apps: { getByDomain, getBySlugWithTools, getBySlugsWithTools },
			})),
		};
	});

vi.mock("./lib/api-client", () => ({ getApiClient }));

vi.mock("@tedix/mcp-shared/transport", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@tedix/mcp-shared/transport")>();
	return {
		...actual,
		mountMcp: vi.fn(
			async () =>
				new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
		),
	};
});

const { buildMcpServer } = vi.hoisted(() => ({
	buildMcpServer: vi.fn(async () => ({}) as unknown),
}));

vi.mock("./mcp/server-factory", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./mcp/server-factory")>();
	return { ...actual, buildMcpServer };
});

import { aggregateAndPrefixTools } from "./aggregate-surface";
import { prefetchAggregateEntries } from "./aggregate-prefetch";
import { resolveUpstreamToolsInternally } from "./aggregate-internal-tools";
import { UPSTREAM_ATTEMPT_TIMEOUT_MS } from "./upstream";
import { executeMcpTransport } from "./mcp/handler-mcp-transport";
import type { ToolExecutionContext } from "./mcp/handler-types";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	aggregateSurfaceCache,
	aggregateSurfaceInFlight,
} from "./aggregate-surface-cache";
import worker from "./index";

beforeEach(() => {
	aggregateSurfaceCache.clear();
	aggregateSurfaceInFlight.clear();
});

function createExecutionContext() {
	return {
		waitUntil: vi.fn((promise: Promise<unknown>) => {
			promise.catch(() => {});
		}),
		passThroughOnException: vi.fn(),
	} as unknown as ExecutionContext;
}

function createEnv() {
	return {
		ENVIRONMENT: "development",
		MCP_URL: "https://mcp.tedix.tech",
		API_URL: "https://api.tedix.tech",
		MCP_UI_URL: "https://mcp-ui.tedix.tech",
		GIT_SHA: `test-${Math.random().toString(36).slice(2)}`,
		DESCOPE_AIH_BASE_URL: "https://api.descope.com",
		DEFAULT_APP_SLUG: "",
		DO_NOT_TRACK: "1",
		API_SERVICE: { fetch: vi.fn() },
	} as unknown as CloudflareEnv;
}

interface AppFixture {
	slug: string;
	mcpConfig?: Record<string, unknown>;
	tools?: Array<Record<string, unknown>>;
}

function appResponse({ slug, mcpConfig, tools }: AppFixture) {
	return {
		app: {
			id: `app-${slug}`,
			slug,
			name: slug,
			domain: null,
			organizationId: `org-${slug}`,
			description: null,
			logoUrl: null,
			customMcpDomain: null,
			openaiChallengeToken: null,
			openaiAppId: null,
			appStoreStatus: null,
			visibility: "public",
			discoveryStatus: null,
			metadata: mcpConfig ? { mcpConfig } : null,
		},
		tools: tools ?? [],
		catalogMcp: null,
		catalogResources: [],
		catalogResourceTemplates: [],
	};
}

function tool(toolId: string) {
	return {
		id: `tool-${toolId}`,
		toolId,
		title: toolId,
		description: null,
		toolTypeId: "external",
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
		config: { endpoint: `https://upstream.example/${toolId}` },
		enabled: true,
		visibility: "public",
		authRequired: false,
	};
}

/** Wire both the single-slug and the batched upstream against one fixture set. */
function installFixtures(fixtures: AppFixture[]) {
	const bySlug = new Map(fixtures.map((f) => [f.slug, appResponse(f)]));
	getBySlugWithTools.mockImplementation(async ({ slug }: { slug: string }) => {
		return bySlug.get(slug) ?? { app: null, tools: [] };
	});
	getBySlugsWithTools.mockImplementation(
		async ({ apps }: { apps: Array<{ slug: string }> }) => ({
			// Positionally parallel to the request, every entry present.
			results: apps.map(({ slug }) => ({
				slug,
				...(bySlug.get(slug) ?? { app: null, tools: [] }),
			})),
		}),
	);
	return bySlug;
}

async function serveAndCaptureTools(hostSlug: string, env = createEnv()) {
	const response = await worker.fetch(
		new Request(`https://${hostSlug}.mcp.tedix.tech/mcp`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		}),
		env,
		createExecutionContext(),
	);
	expect(response.status).toBe(200);
	const cachedData = (buildMcpServer.mock.calls.at(-1) as unknown[])[0] as {
		tools: Array<{ toolId: string }>;
	};
	// Drop the host's own first-class `home__*` tools — only aggregated entries
	// are under test here.
	return cachedData.tools
		.map((t) => t.toolId)
		.filter((id) => id.includes("__") && !id.startsWith("home__"));
}

/** Which aggregate ENTRIES (never the host apps) were resolved one at a time. */
function singleResolveSlugs(...hostSlugs: string[]): string[] {
	return getBySlugWithTools.mock.calls
		.map((call) => (call[0] as { slug: string }).slug)
		.filter((slug) => !hostSlugs.includes(slug));
}

function hostWith(slug: string, entrySlugs: string[]): AppFixture[] {
	return [
		{
			slug,
			mcpConfig: {
				authMode: "public",
				aggregateApps: entrySlugs.map((entry) => ({ slug: entry })),
			},
		},
		...entrySlugs.map((entry) => ({
			slug: entry,
			tools: [tool(`${entry}_list`)],
		})),
	];
}

describe("aggregate entry resolution is batched", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		getByDomain.mockResolvedValue({ app: null });
		getBySlugWithTools.mockResolvedValue({ app: null, tools: [] });
		buildMcpServer.mockResolvedValue({} as unknown);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("coalesces late nested prefetches behind the invocation's active batch", async () => {
		vi.useFakeTimers();
		const slugs = ["first-prefetch", "late-prefetch-a", "late-prefetch-b"];
		installFixtures(slugs.map((slug) => ({ slug, tools: [tool(slug)] })));
		const fetchBatch = getBySlugsWithTools.getMockImplementation()!;
		const releaseFirstBatch = Promise.withResolvers<void>();
		getBySlugsWithTools.mockImplementationOnce(async (input) => {
			await releaseFirstBatch.promise;
			return fetchBatch(input);
		});
		const env = createEnv();
		const ctx = createExecutionContext();
		const prefetch = (slug: string) =>
			prefetchAggregateEntries([{ slug }], env, new Set(), "test-late", ctx);
		const first = prefetch(slugs[0]!);
		await vi.advanceTimersByTimeAsync(30);
		const late = slugs.slice(1).map(prefetch);
		try {
			await vi.advanceTimersByTimeAsync(30);
			expect(getBySlugsWithTools).toHaveBeenCalledTimes(1);
		} finally {
			releaseFirstBatch.resolve();
		}
		await vi.advanceTimersByTimeAsync(30);
		await Promise.all([first, ...late]);
		expect(getBySlugsWithTools.mock.calls.map(([input]) => input.apps)).toEqual(
			[[{ slug: slugs[0] }], [{ slug: slugs[1] }, { slug: slugs[2] }]],
		);
	});

	it("cancels a timed-out prefetch, logs its cause, and lets joiners share a fallback", async () => {
		vi.useFakeTimers();
		const slug = "timed-prefetch";
		installFixtures([{ slug, tools: [tool(slug)] }]);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const env = createEnv();
		const ctx = createExecutionContext();
		getBySlugsWithTools.mockImplementationOnce(() => new Promise(() => {}));
		const prefetch = prefetchAggregateEntries(
			[{ slug }],
			env,
			new Set(),
			"test-timeout",
			ctx,
		);
		await vi.advanceTimersByTimeAsync(30);
		const resolve = () =>
			resolveUpstreamToolsInternally(
				{ slug },
				env,
				undefined,
				"test-timeout",
				true,
				ctx,
			);
		const sources = Promise.all([resolve(), resolve()]);
		expect(getBySlugWithTools).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(UPSTREAM_ATTEMPT_TIMEOUT_MS);
		await prefetch;
		expect(
			(await sources).map(({ tools }) => tools.map((t) => t.toolId)),
		).toEqual([[slug], [slug]]);
		expect(getBySlugWithTools).toHaveBeenCalledTimes(1);
		expect(getBySlugsWithTools.mock.calls[0]?.[1].signal.aborted).toBe(true);
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "aggregate.prefetch_failed",
				reason: "upstream_timeout",
				appCount: 1,
			}),
		);
	});

	it("resolves a large aggregate without overlapping full-schema prefetch batches", async () => {
		const entries = Array.from({ length: 41 }, (_, i) => `batch-bound-${i}`);
		installFixtures(hostWith("batch-bound-host", entries));
		const fetchBatch = getBySlugsWithTools.getMockImplementation()!;
		const firstBatchStarted = Promise.withResolvers<void>();
		const releaseFirstBatch = Promise.withResolvers<void>();
		getBySlugsWithTools.mockImplementationOnce(async (input) => {
			firstBatchStarted.resolve();
			await releaseFirstBatch.promise;
			return fetchBatch(input);
		});
		const request = serveAndCaptureTools("batch-bound-host");
		await firstBatchStarted.promise;
		try {
			expect(getBySlugsWithTools).toHaveBeenCalledTimes(1);
		} finally {
			releaseFirstBatch.resolve();
		}
		expect(await request).toHaveLength(entries.length);
		expect(getBySlugsWithTools).toHaveBeenCalledTimes(3);
		expect(singleResolveSlugs("batch-bound-host")).toEqual([]);
	});

	it("does not share a warm source cache across host organizations", async () => {
		const entries = ["warm-a", "warm-b"];
		installFixtures(hostWith("warm-host", entries));

		// These fixtures belong to different organizations, so each must resolve
		// its own permitted surface even when source slugs are identical.
		await serveAndCaptureTools("warm-host");
		expect(getBySlugsWithTools).toHaveBeenCalledTimes(1);

		installFixtures([
			...hostWith("warm-host-2", entries),
			...hostWith("warm-host", entries),
		]);
		await serveAndCaptureTools("warm-host-2");

		// A distinct organization must not inherit the first host's authority.
		expect(getBySlugsWithTools).toHaveBeenCalledTimes(2);
		expect(singleResolveSlugs("warm-host", "warm-host-2")).toEqual([]);
	});
});

describe("aggregate entries link by stable app id", () => {
	const REFUSED_ID = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";

	type BatchRequest = {
		slug: string;
		appId?: string;
		hostOrganizationId?: string;
	};

	function appWithIdentity(
		fixture: AppFixture,
		identity: { id: string; organizationId: string },
	) {
		const response = appResponse(fixture);
		return { ...response, app: { ...response.app, ...identity } };
	}

	/**
	 * Wire upstream resolution like apps/api: slug requests resolve by slug and
	 * id requests by id. Ownership is apps/api's job (proved in packages/db);
	 * here `refusedIds` stands for ids it answered with `app: null`.
	 */
	function installIdFixtures(
		bySlugEntries: Array<ReturnType<typeof appWithIdentity>>,
		byIdEntries: Array<ReturnType<typeof appWithIdentity>>,
		refusedIds: string[] = [],
	) {
		const bySlug = new Map(bySlugEntries.map((e) => [e.app.slug, e]));
		const byId = new Map(byIdEntries.map((e) => [e.app.id, e]));
		const empty = { app: null, tools: [] };
		const answer = (request: BatchRequest) =>
			request.appId
				? refusedIds.includes(request.appId)
					? empty
					: (byId.get(request.appId) ?? empty)
				: (bySlug.get(request.slug) ?? empty);
		getBySlugWithTools.mockImplementation(async ({ slug }: { slug: string }) =>
			answer({ slug }),
		);
		getBySlugsWithTools.mockImplementation(
			async ({ apps }: { apps: BatchRequest[] }) => ({
				results: apps.map((request) => ({
					slug: request.slug,
					...answer(request),
				})),
			}),
		);
	}

	beforeEach(() => {
		vi.clearAllMocks();
		getByDomain.mockResolvedValue({ app: null });
		getBySlugWithTools.mockResolvedValue({ app: null, tools: [] });
		buildMcpServer.mockResolvedValue({} as unknown);
	});

	it("never falls back to the stored slug when apps/api refuses the id", async () => {
		const gateway = appWithIdentity(
			{
				slug: "refused-gateway",
				mcpConfig: {
					authMode: "public",
					// The id names another organization's private app; the stored slug
					// happens to match an app that would resolve.
					aggregateApps: [{ slug: "refused-decoy", appId: REFUSED_ID }],
				},
			},
			{ id: "app-refused-gateway", organizationId: "org-acme" },
		);
		const decoy = appWithIdentity(
			{ slug: "refused-decoy", tools: [tool("decoy_list")] },
			{ id: "app-refused-decoy", organizationId: "org-acme" },
		);
		const foreign = appWithIdentity(
			{ slug: "foreign-private", tools: [tool("private_list")] },
			{ id: REFUSED_ID, organizationId: "org-sample" },
		);
		installIdFixtures([gateway, decoy], [foreign], [REFUSED_ID]);

		const toolIds = await serveAndCaptureTools("refused-gateway");

		expect(toolIds).toEqual([]);
		expect(singleResolveSlugs("refused-gateway")).toEqual([]);
	});
});

it("executes a shared catalog tool only through the matching tenant proxy", async () => {
	const endpoint = "https://tenant-a.example/mcp";
	const sourceAppId = "app-shared-catalog";
	const binding = {
		sourceAppId,
		organizationId: "org-tenant-a",
		endpoint,
		providerId: "tenant-a-oauth",
	};
	const source = { slug: "shared-catalog", appId: sourceAppId };
	const apps = new Map([
		[
			"shared-catalog",
			appResponse({
				slug: "shared-catalog",
				tools: [
					{
						...tool("get_record"),
						toolTypeId: "mcp",
						config: {
							transport: "mcp",
							mcpServerUrl: "",
							mcpToolName: "get_record",
							tenantMcpEndpointRequired: true,
						},
					},
				],
			}),
		],
		[
			"tenant-a",
			appResponse({
				slug: "tenant-a",
				mcpConfig: {
					aggregateApps: [source],
					tenantMcpBinding: binding,
					connectionProviderId: binding.providerId,
				},
			}),
		],
		[
			"tenant-b",
			appResponse({ slug: "tenant-b", mcpConfig: { aggregateApps: [source] } }),
		],
	]);
	getBySlugWithTools.mockImplementation(async ({ slug }) => apps.get(slug));
	getBySlugsWithTools.mockImplementation(async ({ apps: entries }) => ({
		results: entries.map(({ slug }: { slug: string }) => ({
			slug,
			...apps.get(slug),
		})),
	}));
	const env = createEnv();
	env.API_SERVICE.fetch = vi.fn(async () => Response.json({ json: null }));
	const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body));
		const result =
			body.method === "server/discover"
				? {
						resultType: "complete",
						supportedVersions: ["2026-07-28"],
						capabilities: { tools: {} },
					}
				: {
						resultType: "complete",
						content: [{ type: "text", text: "read worked" }],
					};
		return Response.json({ jsonrpc: "2.0", id: body.id, result });
	});
	const fetchConnectionToken = vi.fn(
		async (_ctx: unknown, _provider: string) => ({ token: "tenant-a-token" }),
	);
	vi.stubGlobal("fetch", fetcher);
	try {
		for (const slug of ["tenant-a", "tenant-b"]) {
			const result = await aggregateAndPrefixTools([{ slug }], env);
			const config = result.tools[0]?.config as unknown as ToolConfig;
			expect(config).toBeDefined();
			const context = {
				env,
				app: { organizationId: `org-${slug}` },
				appId: `app-${slug}`,
				toolId: "get_record",
				config,
			} as ToolExecutionContext<ToolConfig>;
			const call = await executeMcpTransport({}, context, config, {
				fetchConnectionToken,
			});
			expect(call.status).toBe(slug === "tenant-a" ? 200 : 403);
		}
		expect(fetchConnectionToken).toHaveBeenCalledTimes(1);
		expect(fetchConnectionToken.mock.calls[0]?.[1]).toBe(binding.providerId);
		expect(fetcher).toHaveBeenCalled();
		for (const [url, init] of fetcher.mock.calls) {
			expect(url).toBe(endpoint);
			expect(new Headers(init?.headers).get("Authorization")).toBe(
				"Bearer tenant-a-token",
			);
			expect(init?.redirect).toBe("manual");
		}
	} finally {
		vi.unstubAllGlobals();
	}
});
