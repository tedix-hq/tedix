import { createGatewayLedgerApi } from "../test/gateway-ledger";
import { mountMcp } from "@tedix/mcp-shared/transport";
import { describe, expect, it, vi } from "vite-plus/test";
import type { CallerIdentity } from "./mcp/caller-identity";
import type { CachedAppData } from "./mcp/app-context-cache";
import { buildMcpServer } from "./mcp/server-factory";
import { clientSupportsMcpApps } from "./mcp/client-apps-capability";

vi.mock("./mcp/code-run-admission", () => ({
	admitCodeModeRun: vi.fn(async () => ({ allowed: true })),
	executeMeteredCodeMode: ({
		execute,
	}: {
		execute: (onLoad: () => void) => unknown;
	}) => execute(() => {}),
}));

vi.mock("cloudflare:workers", async (importOriginal) => ({
	...(await importOriginal<typeof import("cloudflare:workers")>()),
	tracing: {
		enterSpan: (_name: string, callback: (span: unknown) => unknown) =>
			callback({ setAttribute: vi.fn() }),
	},
}));

vi.mock("@cloudflare/codemode", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@cloudflare/codemode")>();
	const sanitizeToolName = (name: string) =>
		name.replace(/[^a-zA-Z0-9_]/g, "_");
	return {
		DynamicWorkerExecutor: class DynamicWorkerExecutor {
			async execute(
				code: string,
				providers: Array<{
					name: string;
					fns: Record<string, (...args: unknown[]) => Promise<unknown>>;
				}>,
			) {
				const byName = new Map(
					providers.map((provider) => [provider.name, provider]),
				);
				if (code.includes("premium_research_brief")) {
					const payments = byName.get("payments");
					const tool = payments?.fns.premium_research_brief;
					if (!tool) throw new Error("payments.premium_research_brief missing");
					const result = await tool({ topic: "Solana agent payments" });
					return { result, logs: [] };
				}
				if (code.includes("nosana.get_deployments")) {
					const nosana = byName.get("nosana");
					const tool = nosana?.fns.get_deployments;
					if (!tool) throw new Error("nosana.get_deployments missing");
					const result = await tool({ limit: 10 });
					return { result, logs: [] };
				}
				if (code.includes("ui.create_health_sweep")) {
					const ui = byName.get("ui");
					const createHealthSweep = ui?.fns.create_health_sweep;
					if (!createHealthSweep)
						throw new Error("ui.create_health_sweep missing");
					const result = await createHealthSweep({
						checks: [
							{
								namespace: "notion",
								status: "ok",
								summary: "Latest edits read successfully",
							},
							{
								namespace: "gmail",
								status: "blocked",
								summary: "Connection needs re-auth",
							},
							{
								namespace: "nosana",
								status: "warning",
								summary: "Deployments returned but included error states",
							},
						],
						title: "Provider health sweep",
					});
					return { result, logs: [] };
				}
				if (code.includes("ui.get_catalog")) {
					const ui = byName.get("ui");
					const getCatalog = ui?.fns.get_catalog;
					if (!getCatalog) throw new Error("ui.get_catalog missing");
					return { result: await getCatalog({}), logs: [] };
				}
				if (code.includes("ui.create_mcp_app")) {
					const ui = byName.get("ui");
					const createMcpApp = ui?.fns.create_mcp_app;
					if (!createMcpApp) throw new Error("ui.create_mcp_app missing");
					const result = await createMcpApp({
						appName: "Tedix",
						appSlug: "tedix-unified",
						data: { score: 92 },
						html: '<style>.score{font-size:3rem}</style><main><p>Health</p><strong class="score">92</strong></main>',
						summary: "Health score is 92.",
						title: "Generated health card",
					});
					return { result, logs: [] };
				}
				if (code.includes("ui.create_view")) {
					const ui = byName.get("ui");
					const createView = ui?.fns.create_view;
					if (!createView) throw new Error("ui.create_view missing");

					if (code.includes("visual_kind_matrix")) {
						const result = {
							table: await createView({
								appSlug: "tedix",
								appName: "Tedix",
								data: {
									products: [
										{ name: "MacBook Pro", price: "$1,999", score: 91 },
									],
								},
								title: "Forced product table",
								visualKind: "table",
							}),
							comparison: await createView({
								appSlug: "acme",
								appName: "Acme",
								data: {
									rows: [
										{
											name: "MacBook Air",
											merchant: "Example Store",
											price: "$999",
										},
									],
								},
								title: "Forced comparison",
								visualKind: "comparison",
							}),
							timeline: await createView({
								appSlug: "tedix",
								appName: "Tedix",
								data: {
									rows: [
										{
											step: "render",
											status: "running",
											message: "Rendering widget",
										},
									],
								},
								title: "Forced timeline",
								visualKind: "timeline",
							}),
							stats: await createView({
								appSlug: "tedix",
								appName: "Tedix",
								data: {
									totalTools: 447,
									publishedWidgets: 39,
									failedChecks: 2,
								},
								title: "Forced stats",
								visualKind: "stats",
							}),
							chart: await createView({
								appSlug: "tedix",
								appName: "Tedix",
								data: {
									usage: [
										{ date: "2026-05-15", tokens: 1200, cost: 0.42 },
										{ date: "2026-05-16", tokens: 1825, cost: 0.61 },
										{ date: "2026-05-17", tokens: 2440, cost: 0.77 },
									],
								},
								title: "Forced chart",
								visualKind: "chart",
							}),
							timeSeries: await createView({
								appSlug: "tedix",
								appName: "Tedix",
								data: {
									usage: [
										{ date: "2026-05-15", calls: 12 },
										{ date: "2026-05-16", calls: 18 },
										{ date: "2026-05-17", calls: 22 },
									],
								},
								title: "Forced time series",
								visualKind: "timeSeries",
							}),
							categoricalCounts: await createView({
								appSlug: "tedix",
								appName: "Tedix",
								data: {
									rows: [
										{ status: "OK" },
										{ status: "OK" },
										{ status: "Blocked" },
									],
								},
								title: "Forced category counts",
								visualKind: "categoricalCounts",
							}),
							rankedMetrics: await createView({
								appSlug: "tedix",
								appName: "Tedix",
								data: {
									rows: [
										{ name: "Notion", calls: 42 },
										{ name: "Gmail", calls: 18 },
										{ name: "Nosana", calls: 9 },
									],
								},
								title: "Forced ranked metrics",
								visualKind: "rankedMetrics",
							}),
							summary: await createView({
								appSlug: "tedix",
								appName: "Tedix",
								data: {
									products: [
										{ name: "MacBook Pro", price: "$1,999", score: 91 },
									],
									status: "healthy",
									owner: "Tedix OS",
								},
								summary: "Scalar summary beats table inference when requested.",
								title: "Forced summary",
								visualKind: "summary",
							}),
						};
						return { result, logs: [] };
					}

					if (code.includes("bare_array_data")) {
						// Models frequently pass `data` as a bare array. The view
						// builder auto-wraps it under `rows` instead of throwing.
						const result = await createView({
							appSlug: "tedix",
							appName: "Tedix",
							data: [
								{ name: "CTO", role: "engineering" },
								{ name: "CEO", role: "leadership" },
								{ name: "CPO", role: "product" },
							] as unknown as Record<string, unknown>,
							title: "bare_array_data",
							visualKind: "table",
						});
						return { result, logs: [] };
					}

					if (code.includes("preferred_items")) {
						const result = await createView({
							appSlug: "tedix",
							appName: "Tedix",
							data: { items: [{ name: "Alpha", value: 42 }] },
							title: "preferred_items",
						});
						return { result, logs: [] };
					}

					if (code.includes("auto_generated_comparison")) {
						const result = await createView({
							appSlug: "acme",
							appName: "Acme",
							data: {
								listings: [
									{
										chip: "M5",
										color: "Space Black",
										keyboard: "Unspecified",
										memory: "16GB",
										model: "MacBook Pro 14",
										priceDisplay: "EUR 1,445.99",
										priceEUR: 1445.99,
										productName: "MacBook Pro 14 M5 16GB/512GB",
										rating: 4.8,
										url: "https://example.com/macbook-pro-m5",
									},
								],
								query: "macbook m5",
							},
							title: "MacBook M5 prices",
						});
						return { result, logs: [] };
					}

					if (code.includes("auto_generated_timeline")) {
						const result = await createView({
							appSlug: "tedix",
							appName: "Tedix",
							data: {
								events: [
									{
										id: "qa-run-1",
										status: "running",
										message: "Browser QA is capturing the widget",
										createdAt: "2026-05-16T10:00:00.000Z",
									},
								],
							},
							title: "Widget QA run",
						});
						return { result, logs: [] };
					}

					if (code.includes("auto_generated_time_series_chart")) {
						const result = await createView({
							appSlug: "tedix",
							appName: "Tedix",
							data: {
								usage: [
									{ date: "2026-05-15", tokens: 1200, cost: 0.42 },
									{ date: "2026-05-16", tokens: 1825, cost: 0.61 },
									{ date: "2026-05-17", tokens: 2440, cost: 0.77 },
								],
							},
							title: "Token usage trend",
						});
						return { result, logs: [] };
					}

					if (code.includes("forced_generated_bar_chart")) {
						const result = await createView({
							appSlug: "tedix",
							appName: "Tedix",
							data: {
								providers: [
									{ name: "Notion", calls: 42 },
									{ name: "Gmail", calls: 18 },
									{ name: "Nosana", calls: 9 },
								],
							},
							title: "Provider calls",
							visualKind: "chart",
						});
						return { result, logs: [] };
					}

					if (code.includes("empty_layoutspec_fallback")) {
						const result = await createView({
							appSlug: "tedix",
							appName: "Tedix",
							data: {
								providers: [
									{ name: "Notion", calls: 42 },
									{ name: "Gmail", calls: 18 },
									{ name: "Nosana", calls: 9 },
								],
							},
							layoutSpec: {},
							title: "Fallback visual",
							visualKind: "chart",
						});
						return { result, logs: [] };
					}

					if (code.includes("auto_generated_dashboard")) {
						const result = await createView({
							appSlug: "tedix",
							appName: "Tedix",
							data: {
								providers: [
									{
										name: "Notion",
										status: "OK",
										result: "Workspace edits found",
										updatedAt: "2026-05-17T09:00:00.000Z",
									},
									{
										name: "Gmail",
										status: "BLOCKED_AUTH",
										result: "Connection credential not found",
										updatedAt: "2026-05-17T09:01:00.000Z",
									},
									{
										name: "PromptWatch",
										status: "OK",
										result: "Projects listed",
										updatedAt: "2026-05-17T09:02:00.000Z",
									},
								],
								evidence: [
									{
										title: "Notion search",
										status: "completed",
										message: "notion_tedix.notion_search returned results",
										timestamp: "2026-05-17T09:00:00.000Z",
									},
									{
										title: "Gmail probe",
										status: "blocked",
										message: "Credential missing",
										timestamp: "2026-05-17T09:01:00.000Z",
									},
								],
							},
							summary: "Cross-provider health check with one blocked provider.",
							title: "Tedi provider validation",
						});
						return { result, logs: [] };
					}

					if (code.includes("auto_generated_summary")) {
						const result = await createView({
							appSlug: "tedix",
							appName: "Tedix",
							data: {
								status: "healthy",
								owner: "Tedix OS",
								activeWidgets: 12,
							},
							summary: "MCP generative UI surface is healthy.",
							title: "Gateway summary",
						});
						return { result, logs: [] };
					}

					if (code.includes("auto_generated_table")) {
						const result = await createView({
							appSlug: "nosana",
							appName: "Nosana",
							data: {
								deployments: [
									{
										id: "deployment-1",
										status: "RUNNING",
										market: "nvidia-4090",
									},
								],
								stats: [
									{ label: "Total", value: 1 },
									{ label: "Running", value: 1 },
								],
							},
							title: "Nosana deployments",
						});
						return { result, logs: [] };
					}

					if (code.includes("custom_validated_layout")) {
						const validateLayout = ui?.fns.validate_layout;
						if (!validateLayout) throw new Error("ui.validate_layout missing");
						const layoutSpec = {
							root: "root",
							elements: {
								root: {
									type: "Stack",
									props: { gap: 2 },
									children: ["title", "facts"],
								},
								title: {
									type: "Text",
									props: { text: "Validated custom layout" },
								},
								facts: {
									type: "KeyValuePanel",
									props: {
										items: [
											{ label: "Status", value: "published" },
											{ label: "Kind", value: "custom" },
										],
									},
								},
							},
						};
						const validation = (await validateLayout({ layoutSpec })) as {
							valid?: boolean;
							layoutSpec?: Record<string, unknown>;
						};
						if (!validation.valid || !validation.layoutSpec) {
							throw new Error("custom layoutSpec did not validate");
						}
						const result = await createView({
							appSlug: "tedix",
							appName: "Tedix",
							data: {
								status: "published",
								kind: "custom",
							},
							layoutId: "validated-custom-layout",
							layoutSpec: validation.layoutSpec,
							title: "Validated custom layout",
							visualKind: "stats",
						});
						return { result, logs: [] };
					}

					if (code.includes("nested_compact_view")) {
						const view = await createView({
							appSlug: "acme",
							appName: "Acme",
							data: { items: [{ name: "Alpha", value: 42 }] },
							layoutId: "nested-view",
							title: "Nested view",
						});
						return { result: { sourceCount: 1, view }, logs: [] };
					}

					const result = await createView({
						appSlug: "acme",
						appName: "Acme",
						data: {
							products: [{ name: "MacBook Pro", price: "$1,999", score: 91 }],
						},
						layoutId: "macbook-prices",
						layoutSpec: {
							root: "root",
							elements: {
								root: {
									type: "Text",
									props: { text: "MacBook prices" },
									children: [],
								},
							},
						},
						title: "MacBook price comparison",
					});
					return { result, logs: [] };
				}
				if (code.includes("connect_organization_probe")) {
					const names = (ns: string) =>
						Object.keys(byName.get(ns)?.fns ?? {}).sort();
					const listed = (await byName
						.get("discover")
						?.fns.list_namespaces?.({ includeTools: true })) as Record<
						string,
						{ toolNames?: string[] }
					>;
					return {
						result: {
							resend: listed.acme_unified_resend_2?.toolNames,
							crm: listed.acme_unified_crm?.toolNames,
							legacyListed: "acme_unified" in listed,
							legacyCallable: names("acme_unified"),
						},
						logs: [],
					};
				}
				if (code.includes("discover.search")) {
					const discover = byName.get("discover");
					const search = discover?.fns.search;
					if (!search) throw new Error("discover.search missing");
					const query = code.includes("discover_empty_catalog")
						? ""
						: code.includes("health sweep")
							? "multiple provider health sweep"
							: "visual view ui create_view json-render";
					const result = await search(
						code.includes("includeParameters")
							? { query, includeParameters: true, limit: 5 }
							: query,
					);
					return { result, logs: [] };
				}
				if (code.includes("discover.list_namespaces")) {
					const discover = byName.get("discover");
					const listNamespaces = discover?.fns.list_namespaces;
					if (!listNamespaces)
						throw new Error("discover.list_namespaces missing");
					const result = await listNamespaces(
						code.includes("includeTools") ? { includeTools: true } : {},
					);
					return { result, logs: [] };
				}
				return { result: null, logs: [] };
			}
		},
		resolveProvider: (provider: {
			name?: string;
			tools: Record<
				string,
				{ execute: (...args: unknown[]) => Promise<unknown> }
			>;
		}) => ({
			name: provider.name ?? "codemode",
			fns: Object.fromEntries(
				Object.entries(provider.tools).map(([name, tool]) => [
					name,
					tool.execute,
				]),
			),
		}),
		sanitizeToolName,
		ToolDispatcher: actual.ToolDispatcher,
		truncateResult: actual.truncateResult,
	};
});

vi.mock(
	"@tedix/tedi-codemode-core/run-stateless-code",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/tedi-codemode-core/run-stateless-code")
		>()),
		runStatelessCodeMode: async ({
			code,
			executor,
			providers,
		}: {
			code: string;
			executor: {
				execute: (
					code: string,
					providers: Array<unknown>,
				) => Promise<{ logs?: string[]; result: unknown }>;
			};
			providers: Array<unknown>;
		}) => executor.execute(code, providers),
	}),
);

const APP_ID = "07ed3daf-ce65-480d-846a-9e93e5843461";
const ORG_ID = "0f0f0f0f-0000-4000-8000-000000000001";
const TOOL_ROW_ID = "a0e5cef4-ae8d-4451-9ef8-056241c57aea";
const ACCEPT_BOTH = "application/json, text/event-stream";
const CODE =
	'async () => await payments.premium_research_brief({ topic: "Solana agent payments" })';

function createApiService(draft?: string) {
	const ledger = createGatewayLedgerApi();
	return {
		fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request =
				input instanceof Request ? input : new Request(input, init);
			const url = new URL(request.url);
			if (url.pathname === "/rpc/audit/appendChangeRecord") {
				const body = (await request.json()) as {
					json: Parameters<typeof ledger.appendChangeRecord>[0];
				};
				return Response.json({
					json: await ledger.appendChangeRecord(body.json),
				});
			}

			if (url.pathname === "/rpc/skills/listByApp") {
				return Response.json({ json: { skills: [], summaries: [] } });
			}

			if (url.pathname === "/rpc/payments/demoPaidTool") {
				const body = (await request.json()) as { json?: { topic?: string } };
				return Response.json({
					json: {
						message: "Tedix PayMesh paid tool executed",
						topic: body.json?.topic ?? "unknown",
						paid: true,
					},
				});
			}

			if (url.pathname === "/rpc/nosana/listDeployments") {
				return Response.json({
					json: {
						...(draft ? { draft } : {}),
						deployments: [
							{
								id: "deployment-1",
								name: "tedix-private-service",
								status: "RUNNING",
							},
						],
						pagination: { limit: 10, total_items: 1 },
					},
				});
			}

			return Response.json(
				{ code: "NOT_FOUND", message: `Unexpected API path: ${url.pathname}` },
				{ status: 404 },
			);
		}),
	};
}

function createCachedData(): CachedAppData {
	const now = new Date("2026-05-10T00:00:00.000Z").toISOString();
	return {
		app: {
			id: APP_ID,
			organizationId: ORG_ID,
			name: "PayMesh Demo",
			slug: "paymesh-demo",
			domain: null,
			description: "x402 payment-gated MCP app",
			logoUrl: null,
			customMcpDomain: null,
			openaiChallengeToken: null,
			openaiAppId: null,
			appStoreStatus: "draft",
			visibility: "public",
			discoveryStatus: "scraped",
		},
		tools: [
			{
				id: TOOL_ROW_ID,
				toolId: "premium_research_brief",
				toolTypeId: "rpc",
				title: "Premium Research Brief",
				description: "Generate a payment-gated research brief.",
				inputSchema: {
					type: "object",
					properties: { topic: { type: "string" } },
					required: ["topic"],
				},
				outputSchema: null,
				adapterScope: null,
				resultStrategy: null,
				outputTemplate: null,
				widgetKey: null,
				widgetRoute: null,
				widgetAccessible: true,
				authRequired: false,
				visibility: "public",
				icons: null,
				executionTaskSupport: null,
				annotations: null,
				meta: null,
				invocationStatus: null,
				fileParams: null,
				widgetDescription: null,
				widgetPrefersBorder: null,
				widgetDomain: null,
				config: {
					transport: "rpc",
					endpoint: "payments/demoPaidTool",
					"x-tedix/payment": {
						enabled: true,
						protocol: "x402",
						mode: "mock",
						amount: "0.01",
						currency: "USDC",
						asset: "USDC",
						network: "solana-devnet",
						recipient: "TedixPayMeshDemo111111111111111111111111111",
						description:
							"Pay 0.01 USDC on Solana devnet to call the Tedix PayMesh demo tool",
						ttlSeconds: 300,
					},
				},
				schemaDialect: "json-schema-2020-12",
				schemaSource: "manual",
				schemaSourceRef: null,
				schemaSourceHash: null,
				schemaSyncedAt: null,
				sortOrder: 0,
				enabled: true,
				createdAt: now,
				updatedAt: now,
			},
			{
				id: "d5f65150-8ae9-462f-a557-3ecfedb65675",
				toolId: "nosana__get_deployments",
				toolTypeId: "rpc",
				title: "nosana__Get Deployments",
				description: "List Nosana deployments.",
				inputSchema: {
					type: "object",
					properties: { limit: { type: "number" } },
				},
				outputSchema: null,
				adapterScope: null,
				resultStrategy: "text",
				outputTemplate: null,
				widgetKey: "render",
				widgetRoute: null,
				widgetAccessible: true,
				authRequired: false,
				visibility: "public",
				icons: null,
				executionTaskSupport: null,
				annotations: null,
				meta: { "com.tedix/policy": { riskTier: "read", blastRadius: "none" } },
				invocationStatus: null,
				fileParams: null,
				widgetDescription: null,
				widgetPrefersBorder: null,
				widgetDomain: null,
				config: {
					transport: "rpc",
					endpoint: "nosana/listDeployments",
					layoutId: "deployments",
					_sourceAppId: "b1b7e0f4-06b1-4702-b6d9-181500a1c4aa",
					_aggregateNamespace: "nosana",
					layoutSpec: {
						version: "1",
						kind: "table",
						itemsPath: "deployments",
					},
				},
				schemaDialect: "json-schema-2020-12",
				schemaSource: "manual",
				schemaSourceRef: null,
				schemaSourceHash: null,
				schemaSyncedAt: null,
				sortOrder: 1,
				enabled: true,
				createdAt: now,
				updatedAt: now,
			},
		] as unknown as CachedAppData["tools"],
		metadata: {
			mcpConfig: {
				authMode: "public",
				capabilities: [],
				enforcePolicies: false,
				codeMode: true,
				connectionLabel: "paymesh-demo",
				autoAppendSkillInstructions: false,
				toolScopes: { get_deployments: [], premium_research_brief: [] },
			},
		} as CachedAppData["metadata"],
		capabilities: {
			checkout: { enabled: false },
			cart: { enabled: false },
			wishlist: { enabled: false },
			compare: { enabled: false },
			map: { enabled: false },
			externalCta: { enabled: true },
		},
		organizationId: ORG_ID,
		expiresAt: Date.now() + 60_000,
	};
}

function createEnv(apiService: ReturnType<typeof createApiService>) {
	return {
		ENVIRONMENT: "test",
		MCP_URL: "https://mcp.tedi.club",
		API_URL: "https://api.tedi.club",
		MCP_UI_URL: "https://widget.tedi.club",
		GIT_SHA: "test",
		DESCOPE_AIH_BASE_URL: "https://api.descope.com",
		DEFAULT_APP_SLUG: "",
		DO_NOT_TRACK: "1",
		API_SERVICE: apiService,
		LOADER: {},
	} as unknown as CloudflareEnv;
}

function createExecutionContext() {
	return {
		waitUntil: vi.fn((promise: Promise<unknown>) => {
			promise.catch(() => {});
		}),
		passThroughOnException: vi.fn(),
	} as unknown as ExecutionContext;
}

async function postRpc(
	env: CloudflareEnv,
	ctx: ExecutionContext,
	body: unknown,
) {
	return postRpcWithData(env, ctx, createCachedData(), body);
}

async function postRpcWithData(
	env: CloudflareEnv,
	ctx: ExecutionContext,
	cachedData: CachedAppData,
	body: unknown,
	callerIdentity?: CallerIdentity,
) {
	const requestedToolName =
		!Array.isArray(body) &&
		body &&
		typeof body === "object" &&
		(body as { method?: unknown }).method === "tools/call"
			? ((body as { params?: { name?: string } }).params?.name ?? undefined)
			: undefined;
	const server = await buildMcpServer(
		cachedData,
		callerIdentity,
		env,
		ctx,
		"paymesh-demo",
		"codemode-payment-test-trace",
		undefined,
		undefined,
		requestedToolName,
		undefined,
		undefined,
		undefined,
		clientSupportsMcpApps(body),
	);
	const response = await mountMcp(
		server,
		new Request("https://paymesh-demo.mcp.tedi.club/mcp", {
			method: "POST",
			headers: {
				Accept: ACCEPT_BOTH,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
		}),
		{
			route: "/mcp",
			cors: { origin: "https://paymesh-demo.mcp.tedi.club" },
		},
	);
	if (
		!(response.headers.get("Content-Type") ?? "").includes("text/event-stream")
	) {
		return response;
	}

	const message = await readJsonRpcResponse<unknown>(response);
	return Response.json(message, { status: response.status });
}

async function readJsonRpcResponse<T>(response: Response): Promise<T> {
	if (
		!(response.headers.get("Content-Type") ?? "").includes("text/event-stream")
	) {
		return (await response.json()) as T;
	}

	const messages = (await response.text())
		.split("\n")
		.filter((line) => line.startsWith("data:"))
		.map((line) => JSON.parse(line.slice(5).trim()) as unknown);
	const responseMessage = messages
		.toReversed()
		.find(
			(message) =>
				message !== null && typeof message === "object" && "id" in message,
		);
	if (!responseMessage) {
		throw new Error(
			"MCP SSE response did not contain a JSON-RPC response message",
		);
	}

	return responseMessage as T;
}

describe("Code Mode payment-gated tools", () => {
	it("surfaces inner paid tool requirements and accepts outer code-tool payment proof", async () => {
		const apiService = createApiService();
		const env = createEnv(apiService);
		const ctx = createExecutionContext();

		const listResponse = await postRpc(env, ctx, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
		});
		const listBody = (await listResponse.json()) as {
			result: { tools: Array<{ name: string }> };
		};
		expect(listBody.result.tools.map((tool) => tool.name)).toContain("code");

		const unpaidResponse = await postRpc(env, ctx, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: {
				name: "code",
				arguments: { code: CODE },
			},
		});
		const unpaidBody = (await unpaidResponse.json()) as {
			result: {
				isError: boolean;
				_meta: {
					[key: string]: unknown;
					"x-tedix/payment-required": {
						requirements: {
							x402Version: number;
							resource: {
								url: string;
								description?: string;
								mimeType?: string;
							};
							accepts: Array<{
								network: string;
								amount: string;
								extra: { requirementId: string; paymentRequestId: string };
							}>;
						};
					};
				};
			};
		};
		expect(unpaidBody.result.isError).toBe(true);
		const requirements =
			unpaidBody.result._meta["x-tedix/payment-required"].requirements;
		expect(requirements.x402Version).toBe(2);
		expect(requirements.resource.url).toContain(
			"mcp://paymesh-demo/tools/premium_research_brief",
		);
		expect(unpaidBody.result._meta["x402/error"]).toEqual(requirements);
		expect(requirements.accepts[0]).toMatchObject({
			network: "solana:devnet",
			amount: "10000",
		});

		const requirementId = requirements.accepts[0]?.extra.requirementId;
		expect(requirements.accepts[0]?.extra.paymentRequestId).toMatch(
			/^[0-9a-f-]{36}$/,
		);
		const paidResponse = await postRpc(env, ctx, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: {
				name: "code",
				arguments: { code: CODE },
				_meta: {
					"x402/payment": {
						mockPaid: true,
						requirementId,
						toolId: "premium_research_brief",
						amount: "0.01",
						network: "solana-devnet",
					},
				},
			},
		});
		const paidBody = (await paidResponse.json()) as {
			result: {
				content: Array<{ text: string }>;
				_meta: Record<string, unknown>;
			};
		};
		expect(paidBody.result.content[0]?.text).toContain(
			"Tedix PayMesh paid tool executed",
		);
		expect(paidBody.result._meta["x402/payment-response"]).toMatchObject({
			protocol: "x402",
			mode: "mock",
			requirementId,
			settled: true,
			ledger: {
				table: "mcp_payment_events",
			},
		});
		expect(
			(
				paidBody.result._meta["x402/payment-response"] as Record<
					string,
					unknown
				>
			).receiptId,
		).toMatch(/^[0-9a-f-]{36}$/);

		const paidViaArgumentResponse = await postRpc(env, ctx, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: {
				name: "code",
				arguments: {
					invocation: {
						callable: "payments.premium_research_brief",
						args: { topic: "Solana agent payments" },
					},
					payment: {
						mockPaid: true,
						requirementId,
						toolId: "premium_research_brief",
						amount: "0.01",
						network: "solana-devnet",
					},
				},
				_meta: { host: "codex" },
			},
		});
		const paidViaArgumentBody = (await paidViaArgumentResponse.json()) as {
			result: {
				content: Array<{ text: string }>;
				_meta: Record<string, unknown>;
			};
		};
		expect(paidViaArgumentBody.result.content[0]?.text).toContain(
			"Tedix PayMesh paid tool executed",
		);
		expect(
			paidViaArgumentBody.result._meta["x402/payment-response"],
		).toMatchObject({
			protocol: "x402",
			mode: "mock",
			requirementId,
			settled: true,
			ledger: {
				table: "mcp_payment_events",
			},
		});
	});
});
