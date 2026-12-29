import {
	bindings,
	defineConfig,
	defineWorker,
	exports,
	triggers,
} from "cf/config";
import { deployValues } from "@tedix/deploy-values";

const runtimeEnv = (
	globalThis as typeof globalThis & {
		process?: { env?: Record<string, string | undefined> };
	}
).process?.env;
const releaseSha = runtimeEnv?.GIT_SHA ?? runtimeEnv?.GITHUB_SHA ?? "unknown";
const aggregateEpochKvId = runtimeEnv?.MCP_AGGREGATE_EPOCH_KV_ID?.trim();
// `bun run dev:remote` opts into shared production data; `bun dev` stays local.
const remoteDev =
	runtimeEnv?.TEDIX_DEV_REMOTE_TARGET === "shared-production-data";
export const compatibilityDate = "2026-05-14";
// `enable_request_signal` opts pre-2026-11-17 compatibility dates into
// aborting `request.signal` when a client disconnects before SSE starts.
// `new_module_registry` parses a module when something first imports it, so a
// new instance does not pay for the whole gateway before its first answer.
export const compatibilityFlags = [
	"nodejs_compat",
	"global_fetch_strictly_public",
	"enable_request_signal",
	"new_module_registry",
];
// Shown wherever production takes a value from the private deploy values.
const PLACEHOLDER = "configured-via-private-overlay";
export const productionIngress = {
	workersDev: false,
	previewUrls: false,
} as const;

export default defineConfig(({ mode }) => {
	const production = mode === "production";
	// Isolated `bun dev`: no remote data, no production ids.
	const local = !production && !remoteDev;
	const worker = (name: string) => (production ? `${name}-production` : name);
	const lane = production ? "production" : "development";
	// Live production values when Ship sets TEDIX_DEPLOY_VALUES; otherwise
	// every lookup returns the placeholder beside it.
	const live = deployValues({ mode });
	const service = (surface: string, name: string) =>
		production ? live.worker(surface, worker(name)) : name;
	const workerName = service("mcp", "public-installation-mcp");
	const liveUrl = (host: string) =>
		live.active ? `https://${live.host(host, "")}` : PLACEHOLDER;

	return {
		...(live.active ? { accountId: live.account("") } : {}),
		worker: defineWorker({
			name: workerName,
			entrypoint: "src/index.ts",
			compatibilityDate,
			// `global_fetch_strictly_public` is a security boundary. This Worker
			// fetches URLs it did not choose (an app's `upstreamMcpUrl`, upstream
			// redirects, an OAuth client's metadata document). `@tedix/ssrf-guard`
			// screens the URL before DNS, so a public-looking hostname that resolves
			// to a private address passes it; the flag makes every global `fetch()`
			// leave as public Internet traffic instead of reaching a zone origin.
			compatibilityFlags,
			workersDev: productionIngress.workersDev,
			previewUrls: productionIngress.previewUrls,
			...(live.active
				? {
						domains: live.domains("mcp", []),
						// The custom domain alone loses to the zone-wide CMS catch-all,
						// so the apex also needs its route.
						triggers: live
							.routes("mcp", [])
							.map((route) => triggers.fetch(route)),
					}
				: {}),
			// Production runs fetch handlers next to the core Postgres database.
			...(production ? { placement: { region: "aws:eu-central-1" } } : {}),
			logpush: true,
			// Workers Cache key: entrypoint, URL, Vary values and ctx.props; caller
			// scope rides a header and is not part of it. Only the unauthenticated
			// `.well-known` discovery documents send a cacheable `Cache-Control`;
			// `/mcp` never does and `/health` sends `no-store`. Cross-version reuse
			// stays off so a response shape never outlives its deploy.
			cache: { enabled: true },
			observability: {
				enabled: true,
				logs: { invocationLogs: true, headSamplingRate: 1 },
				traces: { enabled: true, headSamplingRate: 0.05 },
			},
			// Live SQLite-backed class. Keep it with the same storage: a changed
			// storage is rejected and a deleted state drops every subscription stream.
			exports: {
				McpSubscriptionDurableObject: exports.durableObject({
					storage: "sqlite",
				}),
			},
			env: {
				// Optional KV Instant namespace for the tiny activation pointer only.
				// KV Instant is private beta and uses the normal KV binding API after
				// the namespace is created with mode="instant". Leaving the id unset
				// preserves the existing R2/Cache API path in every lane.
				...(aggregateEpochKvId
					? {
							AGGREGATE_EPOCH_KV: bindings.kv({
								id: aggregateEpochKvId,
								dev: { remote: remoteDev },
							}),
						}
					: {}),
				// Core tables live in Postgres. Only production binds this Hyperdrive
				// config; local and development lanes use CORE_DATABASE_URL. An
				// installation can give MCP its own config (mcpCoreHyperdrive), for
				// example a data-only login; otherwise it shares the core config.
				...(production
					? {
							CORE_HYPERDRIVE: bindings.hyperdrive({
								id: live.hyperdriveOr(
									"mcpCoreHyperdrive",
									live.hyperdrive(
										"hyperdrive",
										"00000000000000000000000000000000",
									),
								),
							}),
						}
					: {}),
				CORE_STORE: bindings.text("postgres"),
				// Precomputed aggregate tool surface, read by a cold isolate instead of
				// re-running the live fan-out.
				AGGREGATE_CACHE: bindings.r2({
					...live.r2("mcpAggregateCache", {
						name: "public-installation-bucket",
					}),
					dev: { remote: remoteDev },
				}),
				ANALYTICS: bindings.analyticsEngineDataset({
					name: live.analytics("analytics", "public_installation_dataset"),
				}),
				CODEMODE_ANALYTICS: bindings.analyticsEngineDataset({
					name: live.analytics(
						"codemodeAnalytics",
						"public_installation_dataset",
					),
				}),
				D1_REQUESTS: bindings.analyticsEngineDataset({
					name: live.analytics("d1Requests", "public_installation_dataset"),
				}),
				// Code Mode sandbox for the search and execute meta-tools.
				LOADER: bindings.workerLoader(),
				WORKER_VERSION: bindings.versionMetadata(),
				// Stateful SSE streams for subscriptions/listen.
				MCP_SUBSCRIPTIONS: bindings.durableObject({
					worker: workerName,
					exportName: "McpSubscriptionDurableObject",
				}),
				// Runs config-driven async MCP tools (tasks) and backs `mcp_tasks` rows.
				GENERIC_TASKS_WORKFLOW: bindings.workflow({
					worker: workerName,
					exportName: "GenericTasksWorkflow",
					name: worker("generic-tasks-workflow"),
				}),
				MCP_RATE_LIMITER: bindings.rateLimit({
					namespace: "1001",
					simple: { limit: 100, period: 60 },
				}),
				MCP_PRINCIPAL_RATE_LIMITER: bindings.rateLimit({
					namespace: "1004",
					simple: { limit: 600, period: 60 },
				}),
				MCP_WRITE_RATE_LIMITER: bindings.rateLimit({
					namespace: "1002",
					simple: { limit: 30, period: 60 },
				}),
				MCP_HIGH_RISK_RATE_LIMITER: bindings.rateLimit({
					namespace: "1003",
					simple: { limit: 5, period: 60 },
				}),
				API_SERVICE: bindings.worker({
					// scripts/dev-local.ts runs apps/api under this local name.
					worker: local
						? "public-installation-api"
						: service("api", "public-installation-api"),
					exportName: "McpEntrypoint",
				}),
				// Runs only this gateway's grant and session checks (apps/gateway-auth).
				// Both stay on this binding: the API starts too slowly for their 4 s.
				GATEWAY_AUTH: bindings.worker({
					worker: service("gateway-auth", "public-installation-gateway-auth"),
					exportName: "GatewayAuthEntrypoint",
				}),
				TEDI_SERVICE: bindings.worker({
					worker: service("tedi", "public-installation-tedi"),
					exportName: "InternalEntrypoint",
				}),
				// Workspace objects: `/mcp/workspaces/{id}` forwards into the object
				// that owns that workspace, after this gateway's own auth gates.
				WORKSPACE_RUNTIME: bindings.worker({
					worker: service("workspace-do", "public-installation-workspace-do"),
					exportName: "InternalEntrypoint",
				}),
				CMS: bindings.worker({
					worker: service("cms", "public-installation-cms"),
				}),
				DOCS: bindings.worker({
					worker: service("docs", "public-installation-docs"),
				}),
				ENVIRONMENT: bindings.text(lane),
				GIT_SHA: bindings.text(production ? releaseSha : PLACEHOLDER),
				MCP_URL: bindings.text(
					production
						? liveUrl("mcp")
						: local
							? "http://localhost:3000"
							: PLACEHOLDER,
				),
				API_URL: bindings.text(
					production
						? liveUrl("api")
						: local
							? runtimeEnv?.TEDIX_LOCAL_API_URL?.trim() ||
								"http://localhost:8787"
							: PLACEHOLDER,
				),
				MCP_UI_URL: bindings.text(
					production
						? liveUrl("mcpUi")
						: local
							? "http://localhost:3001"
							: PLACEHOLDER,
				),
				// Always api.descope.com: custom domains do not proxy /v1/apps/agentic/*.
				DESCOPE_AIH_BASE_URL: bindings.text(
					local
						? "http://127.0.0.1:9"
						: live.vars("mcp", "DESCOPE_AIH_BASE_URL", PLACEHOLDER),
				),
				// Resolves base-domain MCP requests to this app slug in local runs.
				DEFAULT_APP_SLUG: bindings.text(""),
				// managed, external or disabled, matching the API. Only managed
				// installations charge a credit per code run.
				TEDIX_BILLING_SETTLEMENT_MODE: bindings.text(
					local
						? "disabled"
						: live.vars("mcp", "TEDIX_BILLING_SETTLEMENT_MODE", PLACEHOLDER),
				),
				// Opts out of runtime telemetry counters.
				DO_NOT_TRACK: bindings.text(
					live.vars("mcp", "DO_NOT_TRACK", PLACEHOLDER),
				),
				...(local
					? {
							// `bun dev` (scripts/dev-local.ts) passes disabled Descope
							// placeholders so a local edge never reaches the live project.
							DESCOPE_PROJECT_ID: bindings.text(
								runtimeEnv?.DESCOPE_PROJECT_ID || "local-development-disabled",
							),
							DESCOPE_BASE_URL: bindings.text(
								runtimeEnv?.DESCOPE_BASE_URL || "http://127.0.0.1:9",
							),
							TEDIX_LOCAL_DEMO_ENABLED: bindings.text("true"),
						}
					: {
							DESCOPE_PROJECT_ID: bindings.secret(),
							DESCOPE_BASE_URL: bindings.secret(),
							// Signs the destructive-approval request state and authenticates
							// service-binding calls; key resolution fails closed without it.
							PLATFORM_SERVICE_TOKEN: bindings.secret(),
							// Payload-capture stream; the feature is a no-op wherever they
							// are unset. Removed from the live production Worker on
							// 6 Nov 2026, so a deploy with live values leaves them out.
							...(live.active
								? {}
								: {
										MCP_PAYLOAD_STREAM_ENDPOINT: bindings.secret(),
										MCP_PAYLOAD_STREAM_TOKEN: bindings.secret(),
									}),
						}),
			},
		}),
	};
});
