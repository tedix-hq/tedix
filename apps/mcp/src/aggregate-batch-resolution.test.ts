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
import { executeMcpTransport } from "./mcp/handler-mcp-transport";
import type { ToolExecutionContext } from "./mcp/handler";
import type { ToolConfig } from "@tedix/api-contract/schemas/tools";
import {
	aggregateSurfaceCache,
	aggregateSurfaceInFlight,
	aggregateSurfaceCacheKey,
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

/** App counts carried by each batched call, in call order. */
function batchedAppCounts(): number[] {
	return getBySlugsWithTools.mock.calls.map(
		(call) => ((call[0] ?? { apps: [] }) as { apps: unknown[] }).apps.length,
	);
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

	it.each(["throw", "reject"])(
		"serves aggregate tools when analytics writers %s",
		async (failure) => {
			installFixtures([
				{ slug: "telemetry-source", tools: [tool("list_records")] },
			]);
			const writeDataPoint = vi.fn(() => {
				if (failure === "reject")
					return Promise.reject(
						new Error("Analytics Engine write limit exceeded"),
					);
				throw new Error("Analytics Engine write limit exceeded");
			});
			const env = createEnv();
			env.ANALYTICS = { writeDataPoint } as unknown as AnalyticsEngineDataset;
			const result = await aggregateAndPrefixTools(
				[{ slug: "telemetry-source", prefix: "mount" }],
				env,
				new Set(),
				createExecutionContext(),
				"connect",
			);
			expect(result.tools).toHaveLength(1);
			expect(result.tools[0]?.toolId).toBe("mount__list_records");
			expect(writeDataPoint).toHaveBeenCalled();
		},
	);

	it("isolates an independent request from a stalled source load and degrades the timed-out load without rejecting", async () => {
		vi.useFakeTimers();
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const env = createEnv();
			const fixtures = installFixtures([
				{ slug: "join-timeout-source", tools: [tool("list")] },
			]);
			getBySlugsWithTools.mockRejectedValue(new Error("batch unavailable"));
			getBySlugWithTools
				.mockImplementationOnce(() => new Promise(() => {}))
				.mockImplementationOnce(async ({ slug }: { slug: string }) => {
					return fixtures.get(slug) ?? { app: null, tools: [] };
				});
			const load = (prefix: string) =>
				aggregateAndPrefixTools(
					[{ slug: "join-timeout-source", prefix }],
					env,
					new Set(),
					undefined,
					"connect",
					undefined,
					false,
				);
			const stalled = load("stalled");
			await vi.advanceTimersByTimeAsync(26);

			// An independent request runs its own upstream read rather than joining
			// the stalled request's in-flight promise.
			const independent = await load("independent");
			expect(independent.degraded).toBe(false);
			expect(independent.tools.map((entry) => entry.toolId)).toEqual([
				"independent__list",
			]);
			expect(getBySlugWithTools).toHaveBeenCalledTimes(2);

			// Once L1 is populated by the healthy request, a repeat load reuses it
			// without another upstream call.
			const reused = await load("reused");
			expect(reused.tools.map((entry) => entry.toolId)).toEqual([
				"reused__list",
			]);
			expect(getBySlugWithTools).toHaveBeenCalledTimes(2);

			// The stalled request still degrades cleanly at its own timeout instead
			// of rejecting the catalog.
			const stalledOutcome = stalled.then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			);
			await vi.advanceTimersByTimeAsync(12_001);
			expect(await stalledOutcome).toMatchObject({
				value: { tools: [], degraded: true },
			});
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
		}
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("keeps consent-composed catalogs transient while sharing source caches", async () => {
		const cache = { match: vi.fn(), put: vi.fn(async () => undefined) };
		vi.stubGlobal("caches", { default: cache });
		try {
			const env = createEnv();
			const get = vi.fn().mockResolvedValue(null);
			const put = vi.fn().mockResolvedValue(undefined);
			env.AGGREGATE_CACHE = { get, put } as unknown as R2Bucket;
			installFixtures([{ slug: "transient-source", tools: [tool("list")] }]);
			const entries = ["org-a", "org-b"].map((organizationId) => ({
				slug: "transient-source",
				organizationId,
				prefix: organizationId,
			}));
			const load = () =>
				aggregateAndPrefixTools(
					entries,
					env,
					new Set(),
					undefined,
					"connect",
					undefined,
					false,
				);
			const [first, second] = await Promise.all([load(), load()]);
			// In-flight loads are request-local, so concurrent builds stay isolated.
			expect(second.tools).toEqual(first.tools);
			expect(
				first.tools.map((entry) => [
					entry.toolId,
					entry.config?._multiOrgOrganizationId,
				]),
			).toEqual([
				["org-a__list", "org-a"],
				["org-b__list", "org-b"],
			]);
			const next = await load();
			expect(next).not.toBe(first);
			expect(next.tools).toEqual(first.tools);
			expect(getBySlugsWithTools).toHaveBeenCalledTimes(1);
			// Only the shared source app's definitions touch the durable tier;
			// the combined catalog itself is never written or read as a snapshot.
			for (const [request] of [
				...cache.match.mock.calls,
				...cache.put.mock.calls,
			])
				expect((request as Request).url).toContain("/v1/tool-definitions/");
			expect(put).not.toHaveBeenCalled();
			expect(get.mock.calls.length).toBe(3);
			expect(new Set(get.mock.calls.map(([key]) => key)).size).toBe(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("retains shared aggregate snapshots for ordinary roots", async () => {
		const cache = { match: vi.fn(), put: vi.fn(async () => undefined) };
		vi.stubGlobal("caches", { default: cache });
		try {
			const env = createEnv();
			const get = vi.fn().mockResolvedValue(null);
			const put = vi.fn().mockResolvedValue(undefined);
			env.AGGREGATE_CACHE = { get, put } as unknown as R2Bucket;
			installFixtures([{ slug: "shared-source", tools: [tool("list")] }]);
			const load = () =>
				aggregateAndPrefixTools([{ slug: "shared-source" }], env);
			const first = await load();
			expect(await load()).toBe(first);
			// One snapshot read and write, plus the source app's tool definitions.
			const urls = (calls: unknown[][]) =>
				calls.map(([request]) => (request as Request).url);
			expect(urls(cache.match.mock.calls)).toEqual([
				expect.not.stringContaining("/v1/tool-definitions/"),
				expect.stringContaining("/v1/tool-definitions/"),
			]);
			expect(urls(cache.put.mock.calls)).toEqual([
				expect.stringContaining("/v1/tool-definitions/"),
				expect.not.stringContaining("/v1/tool-definitions/"),
			]);
			expect(put).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("gives each app of a Connect organization mount its own namespace", async () => {
		installFixtures([
			{
				slug: "acme-unified",
				mcpConfig: {
					aggregateApps: [
						{ slug: "resend-2-acme", prefix: "resend_2_acme" },
						{ slug: "crm-acme" },
					],
				},
				tools: [tool("list_all_mine")],
			},
			{ slug: "resend-2-acme", tools: [tool("list-contacts")] },
			{ slug: "crm-acme", tools: [tool("list_contacts")] },
		]);
		const surface = await aggregateAndPrefixTools(
			[
				{
					slug: "acme-unified",
					prefix: "acme-unified",
					organizationId: "org-acme",
					organizationMount: true,
				},
			],
			createEnv(),
			new Set(),
			undefined,
			"connect",
			undefined,
			false,
		);
		expect(
			surface.tools.map((entry) => [
				entry.toolId,
				entry.config?._aggregateNamespace,
				entry.config?._multiOrgOrganizationId,
			]),
		).toEqual([
			["acme-unified__list_all_mine", "acme-unified", "org-acme"],
			[
				"acme_unified_resend_2__list-contacts",
				"acme_unified_resend_2",
				"org-acme",
			],
			["acme_unified_crm__list_contacts", "acme_unified_crm", "org-acme"],
		]);
	});

	it("carries an organization's reviewed scopes to its per-app namespaces", async () => {
		installFixtures([
			{
				slug: "scoped-unified",
				mcpConfig: {
					aggregateApps: [
						{ slug: "cms-scoped-landing", prefix: "cms_landing" },
						{ slug: "cms-scoped-blog", prefix: "cms_blog" },
						{ slug: "bench-scoped", prefix: "bench" },
					],
					toolScopes: {
						cms_landing: ["mcp:content"],
						cms_blog__media_delete: ["mcp:content.admin"],
						"*": ["mcp:apps"],
					},
				},
				tools: [],
			},
			{ slug: "cms-scoped-landing", tools: [tool("byline_list")] },
			{ slug: "cms-scoped-blog", tools: [tool("media_delete")] },
			{
				slug: "bench-scoped",
				mcpConfig: {
					toolScopes: { calculate: ["mcp:apps.read"], "*": ["mcp:apps"] },
				},
				tools: [tool("calculate")],
			},
		]);
		const surface = await aggregateAndPrefixTools(
			[
				{
					slug: "scoped-unified",
					prefix: "scoped-unified",
					organizationId: "org-scoped",
					organizationMount: true,
				},
			],
			createEnv(),
			new Set(),
			undefined,
			"connect",
			undefined,
			false,
		);
		expect(surface.toolScopes).toEqual({
			scoped_unified_cms_landing: ["mcp:content"],
			scoped_unified_cms_blog__media_delete: ["mcp:content.admin"],
			scoped_unified_bench__calculate: ["mcp:apps.read"],
		});
	});

	it("keeps a selected gateway's native and nested tools under one organization", async () => {
		installFixtures([
			{
				slug: "selected-host",
				mcpConfig: {
					authMode: "public",
					aggregateApps: [
						{
							slug: "selected-gateway",
							prefix: "selected",
							organizationId: "selected-org",
						},
					],
				},
			},
			{
				slug: "selected-gateway",
				mcpConfig: { aggregateApps: [{ slug: "nested-source" }] },
				tools: [tool("native")],
			},
			{ slug: "nested-source", tools: [tool("nested")] },
		]);
		expect(await serveAndCaptureTools("selected-host")).toEqual([
			"selected__native",
			"selected__nested",
		]);
		const surface = (buildMcpServer.mock.calls.at(-1) as unknown[])[0] as {
			tools: Array<{ toolId: string; config: Record<string, unknown> }>;
		};
		expect(
			surface.tools
				.filter((entry) => entry.toolId.startsWith("selected__"))
				.map((entry) => entry.config?._multiOrgOrganizationId),
		).toEqual(["selected-org", "selected-org"]);
		expect(
			aggregateSurfaceCacheKey([
				{ slug: "selected-gateway", organizationId: "selected-org" },
			]),
		).not.toBe(
			aggregateSurfaceCacheKey([
				{ slug: "selected-gateway", organizationId: "different-org" },
			]),
		);
	});

	it("requests schema-free source projections throughout an index rebuild", async () => {
		installFixtures([
			{
				slug: "index-gateway",
				mcpConfig: { aggregateApps: [{ slug: "index-source" }] },
			},
			{ slug: "index-source", tools: [tool("read_record")] },
		]);
		const surface = await aggregateAndPrefixTools(
			[
				{
					slug: "index-gateway",
					organizationMount: true,
					organizationId: "org-index",
					projection: "contract",
				},
			],
			createEnv(),
			new Set(),
			createExecutionContext(),
			"connect",
			undefined,
			false,
		);
		expect(
			surface.tools.some((row) => row.toolId.endsWith("__read_record")),
		).toBe(true);
		const requests = getBySlugsWithTools.mock.calls.flatMap(
			([input]) => input.apps,
		);
		expect(requests.map((request) => request.slug)).toContain("index-source");
		expect(requests.every((request) => request.projection === "contract")).toBe(
			true,
		);
	});

	it("resolves many entries with ONE batched call and no per-entry calls", async () => {
		const entries = Array.from({ length: 12 }, (_, i) => `batched-app-${i}`);
		installFixtures(hostWith("batched-host", entries));

		const toolIds = await serveAndCaptureTools("batched-host");

		// The whole surface is present…
		for (const entry of entries) {
			expect(toolIds).toContain(`${entry}__${entry}_list`);
		}
		// …and it cost exactly one upstream round trip for all 12 entries.
		expect(getBySlugsWithTools).toHaveBeenCalledTimes(1);
		expect(batchedAppCounts()).toEqual([12]);
		// This is the regression: it used to be 12 separate calls.
		expect(singleResolveSlugs("batched-host")).toEqual([]);
	});

	it("splits into bounded chunks instead of one unbounded request", async () => {
		// 25 entries > the 20-app chunk: two calls, never 25.
		const entries = Array.from({ length: 25 }, (_, i) => `chunked-app-${i}`);
		installFixtures(hostWith("chunked-host", entries));

		const toolIds = await serveAndCaptureTools("chunked-host");

		expect(toolIds).toHaveLength(25);
		expect(getBySlugsWithTools).toHaveBeenCalledTimes(2);
		const sizes = batchedAppCounts();
		expect(sizes.every((size) => size <= 20)).toBe(true);
		expect(sizes.reduce((a, b) => a + b, 0)).toBe(25);
		expect(singleResolveSlugs("chunked-host")).toEqual([]);
	});

	it("falls back to per-entry resolution when the batch call fails", async () => {
		const entries = ["failopen-a", "failopen-b", "failopen-c"];
		installFixtures(hostWith("failopen-host", entries));
		getBySlugsWithTools.mockRejectedValue(new Error("apps/api is down"));

		const toolIds = await serveAndCaptureTools("failopen-host");

		// Fail-open: the surface is complete, built the old way.
		for (const entry of entries) {
			expect(toolIds).toContain(`${entry}__${entry}_list`);
		}
		expect(singleResolveSlugs("failopen-host").sort()).toEqual([...entries]);
		for (const [request] of getBySlugWithTools.mock.calls) {
			if (entries.includes(request.slug))
				expect(request.hostOrganizationId).toBe("org-failopen-host");
		}
	});

	it("logs a content-free cause chain when a source app cannot resolve", async () => {
		const bySlug = installFixtures(
			hostWith("failed-source-host", ["failed-source"]),
		);
		getBySlugsWithTools.mockResolvedValue({ results: [] });
		getBySlugWithTools.mockImplementation(
			async ({ slug }: { slug: string }) => {
				if (slug === "failed-source") {
					throw new Error("Bearer private-provider-token", {
						cause: new Error("private upstream response"),
					});
				}
				return bySlug.get(slug) ?? { app: null, tools: [] };
			},
		);
		const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await serveAndCaptureTools("failed-source-host")).toEqual([]);
			const event = warnings.mock.calls
				.map(([entry]) => entry)
				.find(
					(entry) =>
						typeof entry === "object" &&
						entry !== null &&
						(entry as { event?: string }).event ===
							"aggregate.source_resolution_failed",
				);
			expect(event).toMatchObject({
				component: "mcp.router",
				appSlug: "failed-source",
				outcome: "unavailable",
				error: "Content omitted",
				exception: {
					type: "Error",
					message: "Content omitted",
					cause: { type: "Error", message: "Content omitted" },
				},
			});
			expect(JSON.stringify(warnings.mock.calls)).not.toContain(
				"private-provider-token",
			);
			expect(JSON.stringify(warnings.mock.calls)).not.toContain(
				"private upstream response",
			);
		} finally {
			warnings.mockRestore();
		}
	});

	it("treats a short or misaligned batch response as 'not asked for', not as empty", async () => {
		const entries = ["partial-a", "partial-b", "partial-c"];
		const bySlug = installFixtures(hostWith("partial-host", entries));
		// Upstream answers only the first entry.
		getBySlugsWithTools.mockImplementation(
			async ({ apps }: { apps: Array<{ slug: string }> }) => ({
				results: apps
					.slice(0, 1)
					.map(({ slug }) => ({ slug, ...bySlug.get(slug)! })),
			}),
		);

		const toolIds = await serveAndCaptureTools("partial-host");

		// Nothing is silently dropped: the unanswered entries resolve individually.
		for (const entry of entries) {
			expect(toolIds).toContain(`${entry}__${entry}_list`);
		}
		expect(singleResolveSlugs("partial-host").sort()).toEqual([
			"partial-b",
			"partial-c",
		]);
	});

	it("keeps a batched app:null as 'no tools', not as a failed resolve", async () => {
		installFixtures([
			{
				slug: "missing-host",
				mcpConfig: {
					authMode: "public",
					aggregateApps: [{ slug: "present-app" }, { slug: "absent-app" }],
				},
			},
			{ slug: "present-app", tools: [tool("present_list")] },
			// `absent-app` intentionally has no fixture → batched `app: null`.
		]);

		const toolIds = await serveAndCaptureTools("missing-host");

		expect(toolIds).toEqual(["present-app__present_list"]);
		// A known-absent app is an answered request, so it is never re-asked —
		// "no tools" and "not asked for" stay distinguishable.
		expect(singleResolveSlugs("missing-host")).toEqual([]);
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

	it("folds concurrent NESTED single-entry prefetches into one batch", async () => {
		// A nested aggregate's entries are only discovered once its parent
		// resolves, so each nested level used to prefetch its one entry alone and
		// pay a full cold apps/api round trip — single-app prefetches dominated
		// rebuild time. Parents resolve concurrently, so the coalescing window
		// folds their nested prefetches into one batched call.
		installFixtures([
			{
				slug: "nested-host",
				mcpConfig: {
					authMode: "public",
					aggregateApps: [
						{ slug: "mid-a" },
						{ slug: "mid-b" },
						{ slug: "mid-c" },
					],
				},
			},
			...["a", "b", "c"].map((k) => ({
				slug: `mid-${k}`,
				mcpConfig: {
					authMode: "public",
					aggregateApps: [{ slug: `leaf-${k}` }],
				},
			})),
			...["a", "b", "c"].map((k) => ({
				slug: `leaf-${k}`,
				tools: [tool(`leaf_${k}_list`)],
			})),
		]);

		const toolIds = await serveAndCaptureTools("nested-host");

		// Every leaf still resolved through the nesting.
		expect(toolIds.some((id) => id.includes("leaf_a_list"))).toBe(true);
		expect(toolIds.some((id) => id.includes("leaf_c_list"))).toBe(true);

		// Two batched calls total: one for the three mid entries, then one more
		// folding all three leaves. Before coalescing each leaf issued its own.
		expect(getBySlugsWithTools).toHaveBeenCalledTimes(2);
		const secondBatch = getBySlugsWithTools.mock.calls[1]?.[0] as
			| { apps: Array<{ slug: string }> }
			| undefined;
		expect((secondBatch?.apps ?? []).map((a) => a.slug).sort()).toEqual([
			"leaf-a",
			"leaf-b",
			"leaf-c",
		]);
	});

	it("shares ONE prefetch across concurrent cold rebuilds", async () => {
		// The prefetch skipped keys already in `internalToolInFlight` but never
		// registered its own, so concurrent cold requests each fanned the same
		// apps out again, and the duplicates contended for the same apps/api
		// isolates. Without the single-flight guard this expects 3.
		const entries = ["herd-a", "herd-b"];
		installFixtures(hostWith("herd-host", entries));
		const env = createEnv();

		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const original = getBySlugsWithTools.getMockImplementation();
		getBySlugsWithTools.mockImplementationOnce(async (input: unknown) => {
			// Hold the first batch open so the other two rebuilds start while it
			// is still in flight — the exact race the guard exists for.
			await gate;
			return original?.(input);
		});

		const inFlight = [
			serveAndCaptureTools("herd-host", env),
			serveAndCaptureTools("herd-host", env),
			serveAndCaptureTools("herd-host", env),
		];
		release?.();
		await Promise.all(inFlight);

		expect(getBySlugsWithTools).toHaveBeenCalledTimes(1);
	});
});

describe("aggregate entries link by stable app id", () => {
	const PROXY_ID = "3f1c2a4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
	const BASE_ID = "7a8b9c0d-1e2f-4a3b-9c4d-5e6f7a8b9c0d";
	const REFUSED_ID = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";
	// Distinct per case: the per-source L1 cache outlives a single test.
	const SPOOF_ID = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";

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

	function batchedRequests(): BatchRequest[] {
		return getBySlugsWithTools.mock.calls.flatMap(
			(call) => (call[0] as { apps: BatchRequest[] }).apps,
		);
	}

	beforeEach(() => {
		vi.clearAllMocks();
		getByDomain.mockResolvedValue({ app: null });
		getBySlugWithTools.mockResolvedValue({ app: null, tools: [] });
		buildMcpServer.mockResolvedValue({} as unknown);
	});

	it("resolves a gateway → proxy → base chain by id after every slug was renamed", async () => {
		const gateway = appWithIdentity(
			{
				slug: "idlink-gateway",
				mcpConfig: {
					authMode: "public",
					// Both stored slugs are stale: the apps were renamed after linking.
					aggregateApps: [
						{ slug: "idlink-proxy-old", appId: PROXY_ID, prefix: "crm" },
					],
				},
			},
			{ id: "app-idlink-gateway", organizationId: "org-acme" },
		);
		const proxy = appWithIdentity(
			{
				slug: "idlink-proxy-acme",
				mcpConfig: {
					aggregateApps: [{ slug: "idlink-base-old", appId: BASE_ID }],
				},
			},
			{ id: PROXY_ID, organizationId: "org-acme" },
		);
		const base = appWithIdentity(
			{ slug: "idlink-base", tools: [tool("list_contacts")] },
			{ id: BASE_ID, organizationId: "org-platform" },
		);
		installIdFixtures([gateway], [proxy, base]);

		const toolIds = await serveAndCaptureTools("idlink-gateway");

		expect(toolIds).toEqual(["crm__list_contacts"]);
		// Each id entry carried the organization of the app that holds it: the
		// gateway's for the proxy, the proxy's for its nested base entry.
		expect(
			batchedRequests().map(({ slug, appId, hostOrganizationId }) => ({
				slug,
				appId,
				hostOrganizationId,
			})),
		).toEqual([
			{
				slug: "idlink-proxy-old",
				appId: PROXY_ID,
				hostOrganizationId: "org-acme",
			},
			{
				slug: "idlink-base-old",
				appId: BASE_ID,
				hostOrganizationId: "org-acme",
			},
		]);
		// The stale slugs were never looked up.
		expect(singleResolveSlugs("idlink-gateway")).toEqual([]);
	});

	it("still resolves entries written before ids were stored by slug", async () => {
		const gateway = appWithIdentity(
			{
				slug: "mixed-gateway",
				mcpConfig: {
					authMode: "public",
					aggregateApps: [
						{ slug: "mixed-legacy" },
						{ slug: "mixed-linked-old", appId: BASE_ID },
					],
				},
			},
			{ id: "app-mixed-gateway", organizationId: "org-sample" },
		);
		const legacy = appWithIdentity(
			{ slug: "mixed-legacy", tools: [tool("legacy_list")] },
			{ id: "app-mixed-legacy", organizationId: "org-sample" },
		);
		const linked = appWithIdentity(
			{ slug: "mixed-linked", tools: [tool("linked_list")] },
			{ id: BASE_ID, organizationId: "org-sample" },
		);
		installIdFixtures([gateway, legacy], [linked]);

		const toolIds = await serveAndCaptureTools("mixed-gateway");

		expect(toolIds.sort()).toEqual([
			"mixed-legacy__legacy_list",
			"mixed-linked-old__linked_list",
		]);
		const requests = batchedRequests();
		expect(requests.find((r) => r.slug === "mixed-legacy")?.appId).toBe(
			undefined,
		);
		expect(requests.find((r) => r.slug === "mixed-linked-old")).toMatchObject({
			appId: BASE_ID,
			hostOrganizationId: "org-sample",
		});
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

	it("ignores a host organization stored in metadata", async () => {
		const gateway = appWithIdentity(
			{
				slug: "spoof-gateway",
				mcpConfig: {
					authMode: "public",
					aggregateApps: [
						{
							slug: "spoof-target",
							appId: SPOOF_ID,
							hostOrganizationId: "org-sample",
						},
					],
				},
			},
			{ id: "app-spoof-gateway", organizationId: "org-acme" },
		);
		installIdFixtures([gateway], []);

		await serveAndCaptureTools("spoof-gateway");

		expect(batchedRequests()).toEqual([
			expect.objectContaining({
				appId: SPOOF_ID,
				hostOrganizationId: "org-acme",
			}),
		]);
	});

	it("never shares a surface snapshot between an id entry and a slug entry", () => {
		const bySlug = aggregateSurfaceCacheKey([{ slug: "shared-name" }]);
		const byId = aggregateSurfaceCacheKey([
			{ slug: "shared-name", appId: BASE_ID, hostOrganizationId: "org-acme" },
		]);
		const otherHost = aggregateSurfaceCacheKey([
			{ slug: "shared-name", appId: BASE_ID, hostOrganizationId: "org-sample" },
		]);
		expect(new Set([bySlug, byId, otherHost]).size).toBe(3);
		const hostedSlug = aggregateSurfaceCacheKey([
			{ slug: "shared-name", hostOrganizationId: "org-acme" },
		]);
		const otherHostedSlug = aggregateSurfaceCacheKey([
			{ slug: "shared-name", hostOrganizationId: "org-sample" },
		]);
		expect(new Set([bySlug, hostedSlug, otherHostedSlug]).size).toBe(3);
	});
});

describe("nested durable aggregate snapshots", () => {
	it("keeps a cold-isolate Connect rebuild under one second after warm-up and honors schema epochs", async () => {
		vi.useFakeTimers();
		const snapshots = new Map<string, Response>();
		vi.stubGlobal("caches", {
			default: {
				match: vi.fn(async (request: Request) =>
					snapshots.get(request.url)?.clone(),
				),
				put: vi.fn(async (request: Request, response: Response) => {
					snapshots.set(request.url, response.clone());
				}),
			},
		});
		let epoch = "schema-1";
		const env = createEnv();
		const r2Get = vi.fn(async () => null);
		const r2Put = vi.fn(async () => undefined);
		env.AGGREGATE_CACHE = {
			get: r2Get,
			put: r2Put,
		} as unknown as R2Bucket;
		env.AGGREGATE_EPOCH_KV = {
			get: vi.fn(async () => epoch),
		} as unknown as KVNamespace;
		installFixtures([
			{ slug: "alpha", mcpConfig: { aggregateApps: [{ slug: "beta" }] } },
			{ slug: "beta", tools: [tool("list_records")] },
		]);
		const upstream = getBySlugsWithTools.getMockImplementation()!;
		getBySlugsWithTools.mockImplementation(
			async (input: { apps: Array<{ slug: string }> }) => {
				if (input.apps.some((app) => app.slug === "beta")) {
					await new Promise((resolve) => setTimeout(resolve, 9000));
				}
				return upstream(input);
			},
		);
		const entries = [{ slug: "alpha", prefix: "mount" }];
		const ctx = createExecutionContext();
		try {
			const first = aggregateAndPrefixTools(
				entries,
				env,
				new Set(),
				ctx,
				"connect",
				undefined,
				false,
			);
			await vi.runAllTimersAsync();
			expect((await first).tools).toHaveLength(1);
			// The combined consent surface stays transient; only its nested source
			// snapshot may survive an isolate. No second graph is retained in L1.
			// Each source app's tool definitions are durable on their own.
			const snapshotUrls = () =>
				[...snapshots.keys()].filter(
					(url) => !url.includes("/v1/tool-definitions/"),
				);
			expect(snapshotUrls()).toHaveLength(1);

			vi.resetModules();
			const fresh = await import("./aggregate-surface");
			getBySlugsWithTools.mockClear();
			const second = fresh.aggregateAndPrefixTools(
				entries,
				env,
				new Set(),
				ctx,
				"connect",
				undefined,
				false,
			);
			let settled = false;
			const settle = () => {
				settled = true;
			};
			void second.then(settle, settle);
			// Under one second of fake time: the slow upstream (9 s) never runs.
			await vi.advanceTimersByTimeAsync(999);
			expect(settled).toBe(true);
			expect((await second).tools).toHaveLength(1);
			// The root's own definitions come from the durable tier too, so a cold
			// isolate reads no tool rows at all.
			expect(getBySlugsWithTools).not.toHaveBeenCalled();

			const cycle = fresh.aggregateAndPrefixTools(
				[{ slug: "beta", prefix: "mount" }],
				env,
				new Set(["beta", "app-beta"]),
			);
			await vi.runAllTimersAsync();
			expect((await cycle).tools).toHaveLength(0);

			vi.setSystemTime(Date.now() + 120_001);
			const stale = fresh.aggregateAndPrefixTools(
				entries,
				env,
				new Set(),
				ctx,
				"connect",
				undefined,
				false,
			);
			await vi.advanceTimersByTimeAsync(100);
			expect((await stale).tools).toHaveLength(1);
			await vi.runAllTimersAsync();
			expect(ctx.waitUntil).toHaveBeenCalled();

			epoch = "schema-2";
			const changed = fresh.aggregateAndPrefixTools(
				entries,
				env,
				new Set(),
				ctx,
				"connect",
				undefined,
				false,
			);
			await vi.runAllTimersAsync();
			expect((await changed).tools).toHaveLength(1);
			expect(
				getBySlugsWithTools.mock.calls.flatMap(([input]) =>
					input.apps.map((app: { slug: string }) => app.slug),
				),
			).toContain("beta");
			// Nested surfaces stay L2-only: R2 is never read or written for transient
			// roots or their nested subtrees.
			expect(r2Get).not.toHaveBeenCalled();
			expect(r2Put).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
			vi.useRealTimers();
		}
	});
});

describe("aggregate snapshot context", () => {
	it("fresh policy lookup loads only the requested branch and preserves its source path", async () => {
		installFixtures([
			{
				slug: "gateway",
				mcpConfig: {
					aggregateApps: [{ slug: "middle" }, { slug: "unrelated" }],
				},
			},
			{ slug: "middle", mcpConfig: { aggregateApps: [{ slug: "leaf" }] } },
			{ slug: "leaf", tools: [tool("edit")] },
			{ slug: "unrelated", tools: [tool("other")] },
		]);
		const surface = await aggregateAndPrefixTools(
			[{ slug: "gateway", prefix: "gateway", organizationMount: true }],
			createEnv(),
			new Set(),
			createExecutionContext(),
			"gateway",
			{ value: "policy-test", cacheable: false },
			false,
			true,
			"gateway_middle__edit",
		);
		expect(surface.tools).toHaveLength(1);
		expect(surface.tools[0]?.policyMountAppIds).toEqual([
			"app-gateway",
			"app-middle",
			"app-leaf",
		]);
		const requested = [
			...getBySlugWithTools.mock.calls.map(([input]) => input.slug),
			...getBySlugsWithTools.mock.calls.flatMap(([input]) =>
				input.apps.map((app: { slug: string }) => app.slug),
			),
		];
		expect(requested).not.toContain("unrelated");
		await expect(
			aggregateAndPrefixTools(
				[],
				createEnv(),
				new Set(),
				undefined,
				undefined,
				{ value: "cached", cacheable: true },
				true,
				true,
				"gateway_middle__edit",
			),
		).rejects.toThrow("fresh traversal");
	});
	it("records the verified source path only during a fully fresh policy traversal", async () => {
		installFixtures([
			{ slug: "gateway", mcpConfig: { aggregateApps: [{ slug: "middle" }] } },
			{ slug: "middle", mcpConfig: { aggregateApps: [{ slug: "leaf" }] } },
			{
				slug: "leaf",
				tools: [{ ...tool("edit"), policyMountAppIds: ["spoofed"] }],
			},
		]);
		const surface = await aggregateAndPrefixTools(
			[{ slug: "gateway", prefix: "gateway", organizationMount: true }],
			createEnv(),
			new Set(),
			createExecutionContext(),
			"gateway",
			{ value: "policy-test", cacheable: false },
			false,
			true,
		);
		expect(surface.tools).toHaveLength(1);
		expect(surface.tools[0]?.policyMountAppIds).toEqual([
			"app-gateway",
			"app-middle",
			"app-leaf",
		]);
	});
	it("separates organization mounts from app mounts", () => {
		const entry = { slug: "alpha", prefix: "mount" };
		const keys = [
			aggregateSurfaceCacheKey([entry]),
			aggregateSurfaceCacheKey([{ ...entry, organizationMount: true }]),
		];
		expect(new Set(keys).size).toBe(2);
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
