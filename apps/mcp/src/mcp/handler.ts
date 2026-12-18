import {
	HookTurnContextInputSchema,
	HookWorkBoundaryInputSchema,
} from "@tedix/api-contract/schemas/hook-context";
import { projectHomeRead } from "./home-read-projection";
import { readResponseFields } from "./field-selection";
import {
	connectorAccountSelectionAvailable,
	readRequestedConnectorAccount,
} from "./connector-account";
import { isDiscoveryShardTool } from "../aggregate-discovery-shard-build";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { buildStructuredContent, buildTextContent } from "./handler-content";
import { checkSecretEgress } from "./handler-egress";
import { buildRpcToolRequest } from "./handler-rpc-request";
import { recordWorkflowReturnedReferences } from "./workflow-returned-references";
import { readToolConfigExtension } from "./tool-config-extensions";
import type { AppCapabilities } from "@tedix/api-contract/schemas/app-mcp-config";
import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connections";
import type { ProviderIdentityProbeProfile } from "./provider-identity-probe";
import {
	CatalogueTransportConfigSchema,
	NativeProjectionTransportConfigSchema,
	type NativeProjectionTransportCallback,
	CatalogueSearchInputSchema,
	CatalogueDescribeInputSchema,
	type CatalogueTransportCallback,
} from "@tedix/api-contract/schemas/tools";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	type ConnectionRecovery,
	readConnectionRecovery,
} from "@tedix/mcp-shared/tool-result";
import { type DocsFileObservationReceipt } from "@tedix/mcp-shared/read-observation-receipt";
import type { ApiClient } from "../lib/api-client";
import { tediToolCeilingDenial } from "../tedi-tool-ceiling";
import { callApiRpc } from "../lib/rpc";
import { contentFreeMcpException, createMcpLogger } from "../log";
import { type CallerIdentity } from "./caller-identity";
import { getByPath } from "./handlers/path-utils";
import { resolveInternalTransportTimeout } from "./handler-transport-timeouts";
import {
	linkOsGadgetTask,
	OS_GADGET_RUN_ENDPOINT,
	type OsGadgetTaskMarker,
} from "./os-gadget-task";
import type { UpstreamTaskMarker } from "./upstream-task-links";
import type { McpApp } from "./types";
import { buildQueryString } from "./utils/query-params";
import { materializeRestRoute, RestRouteInputError } from "./utils/rest-route";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { fetchConnectionToken } from "./handler-connection-credentials";
import { selectedConnectionInstanceId } from "./credential-identity";
import { fetchOrgConnectionToken } from "./credential-token-lookup";
import { executeExternalTransport } from "./handler-external-transport";
import type { ToolGatewayRouteState } from "./tool-gateway";
import { executeMcpTransport } from "./handler-mcp-transport";
import { executeCodeTransport } from "./handler-code-transport";

/**
 * Tool Handler
 *
 * The universal handler for D1-configured and built-in MCP tools.
 *
 * Supports seven transports:
 * - "rpc": POST to {API_URL}/rpc/{endpoint} with oRPC body format (internal)
 * - "rest": {method} to {API_URL}/v1/{endpoint} (internal)
 * - "external": {method} to {baseUrl}/{endpoint} with credential injection from Descope Token Vault
 * - "mcp": Direct stateless call to upstream MCP server via Streamable HTTP
 * - "code": Execute stored JavaScript in a Dynamic Worker sandbox (globalOutbound: null)
 * - "catalog": Built-in, request-local discovery without a sandbox
 * - "projection": Built-in compositions through request-owned authorized readers
 *
 * Auth: Internal transports use service binding (API_SERVICE).
 * External + MCP transports resolve credentials from Descope Token Vault via connections.fetchTediToken.
 *
 * Transport implementations live in handler-external-transport.ts,
 * handler-mcp-transport.ts and handler-code-transport.ts. This handler owns
 * dispatch and internal RPC/REST execution.
 *
 * @module @tedix/mcp/handler
 */

const log = createMcpLogger("mcp.tool_handler");

/** A broken stored tool row or request setup: the caller cannot fix it. */
const toolConfigInvalid = (error: string) => ({
	status: 500,
	data: { code: "TOOL_CONFIG_INVALID", retryable: false, error },
});

// =============================================================================
// tool execution context
// =============================================================================

/**
 * Context passed to the handler during tool execution
 */
export interface ToolExecutionContext<TConfig = unknown> {
	/** Lifetime of the synchronous MCP request. */
	signal?: AbortSignal;
	/** Exact account requested for this call. Credential resolution still authorizes it. */
	requestedConnectionInstanceId?: string;
	/** Request-local binding from verified Poppy attribution; never caller input. */
	verifiedPoppyAppId?: string;
	/** Request-local API client used for gateway policy reads. */
	apiClient?: ApiClient;
	/** Timing headers from the trusted API service binding only. */
	onServerTiming?: (value: string) => void;
	/** Marks the end of a dispatch stage for per-call timing logs. */
	onStage?: (stage: string) => void;
	/**
	 * Trusted declaration from the app_tools row: an internal tool whose
	 * transport forwards to the public internet. On external and upstream-MCP
	 * transports the scan runs anyway; there the flag only vetoes the
	 * same-organization tedi exemption.
	 */
	publicEgress?: boolean;
	/** Set by the handler when secret-egress scanning makes a gate decision. */
	secretEgressDecision?: Record<string, string>;
	/**
	 * Per-call holder for the organization tool gateway this call routed
	 * through (Work 464d6b8c). The MCP transport writes `applied` when it
	 * diverts the call; the change ledger reads it at append time so the
	 * record pins the resolved policy revision.
	 */
	toolGateway?: ToolGatewayRouteState;
	/** Internal preparation only, after loading an owner-reviewed profile. */
	prepareIdentityProbe?: {
		profile: ProviderIdentityProbeProfile;
		binding: string;
		revalidate: () => Promise<boolean>;
		requireTenantCredential?: boolean;
	};
	/** Internal owner-reviewed policy probe, never read from request metadata. */
	expectedPolicyProbe?: {
		profile: ProviderIdentityProbeProfile;
		binding: string;
		expectedDigest: string;
		revalidate: () => Promise<boolean>;
		requireTenantCredential?: boolean;
	};
	/** Internal policy evidence, never populated from arguments or request metadata. */
	expectedPolicyCredential?: SelectedConnectionCredential;
	/** A server-derived native rule, rechecked immediately before dispatch. */
	expectedNativePolicyRevalidate?: () => Promise<boolean>;
	/** Server-derived connection restriction; never read from tool arguments. */
	noFunds?: boolean;
	/** App ID */
	appId: string;

	/** App entity from API (lighter-weight than full D1 type) */
	app: McpApp;

	/** App capabilities (checkout, cart, etc.) */
	appCapabilities: AppCapabilities;

	/** Environment bindings (includes API_URL for data fetching) */
	env: CloudflareEnv;

	/** Request-local capability; never loaded from tool config or arguments. */
	catalogTransport?: CatalogueTransportCallback;
	/** Only built-in native tools receive this request-owned capability. */
	projectionTransport?: NativeProjectionTransportCallback;

	/** Tool-specific configuration from D1 */
	config: TConfig;

	/** Tool ID (e.g., "search_listings") */
	toolId: string;

	/** Canonical server-projected Code Mode callable, never caller input. */
	callable?: string;

	/**
	 * Raw tool input JSON Schema (D1 `app_tools.input_schema`). The upstream
	 * MCP transport scans it for SEP-2243 `x-mcp-header` bindings to derive
	 * `Mcp-Param-*` request headers on 2026-07-28-negotiated upstream calls.
	 */
	toolInputSchema?: Record<string, unknown>;
	/** Trusted catalog annotations for retries. */
	readOnlyHint?: boolean;
	idempotentHint?: boolean;

	/** Unique request ID for tracing */
	requestId: string;

	/** Per-request trace ID propagated via traceparent. */
	traceId?: string;

	/** Optional W3C tracestate chain preserved for outbound MCP hops. */
	tracestate?: string;

	/** Inbound MCP request _meta. Carries trace context plus Tedix run linkage. */
	requestMeta?: Record<string, unknown>;

	/** Parent Code Mode execution ID when this call is part of a multi-tool run. */
	executionId?: string;

	/**
	 * Adapter scope: controls which adapters to query (from tool config)
	 * - "all": Query all configured adapters
	 * - "primary": Query only the primary adapter
	 * - string[]: Query specific adapters by ID
	 */
	adapterScope?: "all" | "primary" | string[];

	/**
	 * Result strategy: controls how to combine results from multiple adapters (from tool config)
	 * - "merge": Combine all results from all adapters
	 * - "first_success": Return first successful result
	 * - "parallel_all": Run all adapters in parallel and return all results
	 */
	resultStrategy?: "merge" | "first_success" | "parallel_all";

	/** App metadata (mcpConfig, blogConfig, etc.) */
	appMetadata?: Record<string, unknown> | null;

	/** Caller identity from auth context (if authenticated) */
	callerIdentity?: CallerIdentity;

	/** Legacy per-project routing hint from X-Tedix-Connection-Label. */
	connectionLabel?: string;

	/** Original bearer token from the authenticated request. Forwarded to
	 *  upstream service bindings via X-Forwarded-Authorization so they can
	 *  proxy authenticated calls to third-party services. */
	bearerToken?: string;

	/**
	 * Whether the caller opted into the MCP Tasks extension
	 * (`io.modelcontextprotocol/tasks`) via request
	 * `_meta.io.modelcontextprotocol/clientCapabilities.extensions`.
	 *
	 * Per the 2026-07-28 protocol, a server returns a task only when the client
	 * explicitly declared support. Unknown callers, callers without
	 * `clientCapabilities`, and clients that omit the Tasks extension are not
	 * task-capable.
	 */
	clientSupportsTasks?: boolean;
}

// =============================================================================
// tool handler (the universal handler)
// =============================================================================

export interface RpcToolResult {
	data: unknown;
	status: number;
	credentialReceipt?: import("./types").ConnectionCredentialReceipt;
	tokensUsed?: number;
	/** Trusted adapter-only signal; never synthesized from generic result data. */
	providerConfirmation?: string;
	/** Internal-only marker rewritten to a protocol-native MCP Task result. */
	osGadgetTask?: OsGadgetTaskMarker;
	/** Internal-only marker for a proxied upstream CreateTaskResult. */
	upstreamTask?: UpstreamTaskMarker;
	/** Trusted first-party observation accepted at the Docs service-binding boundary. */
	readObservation?: DocsFileObservationReceipt;
	/** Internal marker for source text read through the CMS service binding. */
	cmsThemeSource?: true;
	/** Host-generated only; a pinned credential lookup failed before execution. */
	connectionRecovery?: ConnectionRecovery;
	/** Host-generated only; no credential was on file, so the provider was not called. */
	credentialMissing?: true;
	/** Authenticated Site Builder discovery failed before the tenant tool call. */
	cmsCredentialFailureBeforeDispatch?: true;
}

export class ToolHandler {
	readonly type = "rpc";

	async execute(
		input: Record<string, unknown>,
		ctx: ToolExecutionContext<ToolConfig>,
	): Promise<RpcToolResult> {
		const result = await this.executeTool(input, ctx);
		if (result.status >= 200 && result.status < 300)
			await recordWorkflowReturnedReferences(result.data, ctx);
		return result;
	}

	private async executeTool(
		input: Record<string, unknown>,
		ctx: ToolExecutionContext<ToolConfig>,
	): Promise<RpcToolResult> {
		readResponseFields(input);
		const requestedConnectionInstanceId = readRequestedConnectorAccount(input);
		const { _fields, _tedixAccount, ...upstreamInput } = input;
		input = upstreamInput;
		const config = ctx.config;
		// Home reads take `view` for the gateway only; the API never sees it.
		const homeReadProjection = readToolConfigExtension(
			config,
			"_homeReadProjection",
		);
		let compactHomeRead =
			readToolConfigExtension(config, "_compactHomeRead") === true;
		if (homeReadProjection !== undefined && "view" in input) {
			const { view, ...apiInput } = input;
			compactHomeRead ||= view === "compact";
			input = apiInput;
		}
		if (requestedConnectionInstanceId) {
			const caller = ctx.callerIdentity;
			if (
				!connectorAccountSelectionAvailable(config) ||
				!caller ||
				!["oauth", "user", "external_agent"].includes(caller.authType) ||
				caller.tediId ||
				caller.skillRunId
			)
				return {
					status: 403,
					data: {
						error: "This call does not support selecting a connected account",
					},
				};
		}
		ctx.requestedConnectionInstanceId = requestedConnectionInstanceId;
		// Arguments leave Tedix through any external or upstream-MCP transport,
		// not only tools an owner flagged `publicEgress` (a GitHub search carried
		// a token pattern unscanned on 7 Nov 2026). The flag stays for tools
		// whose own transport is internal but forwards to the public internet.
		// A call to one of the organization's own tedis stays inside Tedix, so
		// neither the transport nor a URL slug that looks like a key makes it
		// egress. A tool an owner flagged `publicEgress` is still scanned.
		const secretEgressDenial = await checkSecretEgress(input, ctx);
		ctx.signal?.throwIfAborted();
		if (secretEgressDenial) return secretEgressDenial;
		// Discovery shard rows have no schema or execution contract.
		if (isDiscoveryShardTool(config)) {
			return {
				status: 409,
				data: {
					error:
						"This tool was loaded for discovery only. Call it from a program that names its namespace directly.",
				},
			};
		}
		const expectedConfig = ctx.requestMeta?.["tedix/expectedToolConfig"];
		if (
			expectedConfig !== undefined &&
			expectedConfig !== (await sha256Hex(JSON.stringify(config)))
		) {
			return {
				status: 409,
				data: { error: "Reviewed tool configuration changed" },
			};
		}
		const expectedRaw = ctx.requestMeta?.["tedix/expectedConnection"];
		if (expectedRaw !== undefined) {
			const expected = readConnectionRecovery(expectedRaw);
			const auth = config.auth;
			if (
				!expected ||
				auth?.type !== "connection" ||
				expected.providerId !== auth.connectionId ||
				expected.connectionInstanceId !== selectedConnectionInstanceId(ctx) ||
				expected.scope !== (auth.credentialScope ?? auth.scope ?? "tenant") ||
				JSON.stringify([...expected.scopes].sort()) !==
					JSON.stringify([...(auth.scopes ?? [])].sort())
			) {
				return {
					status: 409,
					data: {
						error:
							"Selected account or scopes changed while awaiting reconnect; start a new reviewed run",
					},
				};
			}
		}
		const endpoint = config.endpoint;
		const transport = config.transport ?? "rpc";
		if (
			(ctx.expectedPolicyCredential || ctx.expectedPolicyProbe) &&
			transport !== "mcp"
		)
			return {
				status: 403,
				data: {
					error:
						"Policy credential verification is unavailable for this transport",
				},
			};
		if (ctx.callerIdentity?.tediId) {
			const denial = tediToolCeilingDenial(
				ctx.callerIdentity.mcpEndpoints,
				transport,
				endpoint,
			);
			if (denial) return { status: 403, data: { error: denial } };
		}

		if (
			(config.auth?.type === "connection" ||
				selectedConnectionInstanceId(ctx)) &&
			!["mcp", "external"].includes(transport)
		) {
			return {
				status: 403,
				data: {
					error: "Connection credentials are unsupported for this transport",
				},
			};
		}

		if (transport === "projection") {
			const configured =
				NativeProjectionTransportConfigSchema.safeParse(config);
			if (!configured.success || !ctx.projectionTransport)
				return toolConfigInvalid("Native projection unavailable or invalid");
			const parsed = (
				configured.data.endpoint === "hooks/readTurnContext"
					? HookTurnContextInputSchema
					: HookWorkBoundaryInputSchema
			).safeParse(input);
			if (!parsed.success)
				return {
					status: 400,
					data: { error: "Invalid native projection arguments" },
				};
			return {
				status: 200,
				data: await ctx.projectionTransport(configured.data, parsed.data),
			};
		}
		if (transport === "catalog") {
			const configured = CatalogueTransportConfigSchema.safeParse(config);
			if (!configured.success || !ctx.catalogTransport) {
				return toolConfigInvalid("Catalog transport unavailable or invalid");
			}
			const parsed = (
				configured.data.endpoint === "catalog/search"
					? CatalogueSearchInputSchema
					: CatalogueDescribeInputSchema
			).safeParse(input);
			if (!parsed.success)
				return { status: 400, data: { error: "Invalid catalog arguments" } };
			return {
				status: 200,
				data: await ctx.catalogTransport(configured.data, parsed.data),
			};
		}

		// MCP transport — direct stateless call to upstream MCP server
		if (transport === "mcp") {
			return executeMcpTransport(input, ctx, config, {
				fetchConnectionToken: this.fetchConnectionToken.bind(this),
			});
		}

		// Code transport — execute stored JS in a Dynamic Worker sandbox
		if (transport === "code") {
			return executeCodeTransport(input, ctx, config);
		}

		if (
			endpoint === undefined ||
			endpoint === null ||
			(endpoint === "" && transport !== "external")
		) {
			return toolConfigInvalid("No endpoint configured");
		}

		// Path traversal defense — applies to all transports
		if (endpoint.includes("..")) {
			return { data: { error: "Invalid endpoint path" }, status: 400 };
		}

		// External transport — direct REST call to third-party API
		if (transport === "external") {
			return this.executeExternal(input, ctx, config, endpoint);
		}

		const timeout = resolveInternalTransportTimeout(endpoint, config, input);
		const isDev = ctx.env.ENVIRONMENT === "development";

		const request = await buildRpcToolRequest(
			input,
			ctx,
			config,
			endpoint,
			transport,
		);
		if ("status" in request) return request;
		const { params, headers, orgId } = request;
		ctx.onStage?.("requestMs");
		const baseUrl = "https://api";

		if (ctx.expectedNativePolicyRevalidate) {
			const boundParams = JSON.stringify(params);
			let refusal: {
				reason:
					| "transport"
					| "revalidate_failed"
					| "revalidate_false"
					| "params_changed";
				errorClass?: string;
			} | null = null;
			if (transport !== "rpc") {
				refusal = { reason: "transport" };
			} else {
				try {
					if (!(await ctx.expectedNativePolicyRevalidate()))
						refusal = { reason: "revalidate_false" };
				} catch (error) {
					refusal = {
						reason: "revalidate_failed",
						errorClass:
							error instanceof Error ? error.constructor.name : typeof error,
					};
				}
				if (!refusal && JSON.stringify(params) !== boundParams)
					refusal = { reason: "params_changed" };
			}
			ctx.onStage?.("revalidateMs");
			if (refusal) {
				log.warn("Native tool policy revalidation refused", {
					event: "handler.native_policy_revalidate_refused",
					appId: ctx.appId,
					toolName: ctx.toolId,
					reason: refusal.reason,
					...(refusal.errorClass ? { errorClass: refusal.errorClass } : {}),
					...(ctx.traceId ? { traceId: ctx.traceId } : {}),
					...(ctx.executionId ? { executionId: ctx.executionId } : {}),
				});
				return {
					status: 403,
					data: { error: "Native tool policy or arguments changed" },
				};
			}
		}
		const controller = new AbortController();
		const startedAt = Date.now();
		const timer = setTimeout(() => controller.abort(), timeout);
		const signal = ctx.signal
			? AbortSignal.any([ctx.signal, controller.signal])
			: controller.signal;

		try {
			ctx.signal?.throwIfAborted();
			let url: string;
			let status: number;
			let data: unknown;
			let osGadgetTask: OsGadgetTaskMarker | null = null;

			if (transport === "rest") {
				let fetchInit: RequestInit;
				const method = config.method ?? "POST";
				const route = materializeRestRoute(endpoint, params);
				if (method === "GET") {
					const queryString = buildQueryString(route.params);
					url = `${baseUrl}/v1/${route.endpoint}${queryString ? `?${queryString}` : ""}`;
					fetchInit = { method, headers, signal };
				} else {
					url = `${baseUrl}/v1/${route.endpoint}`;
					fetchInit = {
						method,
						headers,
						body: JSON.stringify(route.params),
						signal,
					};
				}
				const fetcher = ctx.env.API_SERVICE.fetch.bind(ctx.env.API_SERVICE);
				const response = await fetcher(url, fetchInit);
				status = response.status;
				const contentType = response.headers.get("content-type") ?? "";
				data = contentType.includes("application/json")
					? await response.json()
					: await response.text();
			} else {
				url = `${baseUrl}/rpc/${endpoint}`;
				const result = await callApiRpc(ctx.env, endpoint, params, {
					headers,
					timeoutMs: timeout,
					signal: ctx.signal,
					onServerTiming: ctx.onServerTiming,
					// A heartbeat only refreshes the lease, so repeating it is safe.
					...(endpoint === "workItems/heartbeatAttempt"
						? { retry: 1, retryStatusCodes: [0, 502, 503] }
						: {}),
				});
				ctx.onStage?.("apiMs");
				status = result.status;
				// Keep existing responsePath configuration stable while the official
				// client owns the transport envelope.
				data = { json: result.data };
			}

			if (isDev) {
				console.log(`[rpc-handler] ${url} → ${status}`);
			}

			if (status >= 400) {
				log.warn("RPC upstream returned error", {
					event: "handler.rpc_upstream_error",
					appId: ctx.appId,
					toolName: ctx.toolId,
					status,
					...(ctx.traceId ? { traceId: ctx.traceId } : {}),
					...(ctx.executionId ? { executionId: ctx.executionId } : {}),
					outcome:
						status >= 500
							? "unavailable"
							: status === 401 || status === 403
								? "denied"
								: status === 409
									? "conflict"
									: "invalid",
				});
			}

			// Extract via responsePath
			const responsePath =
				config.responsePath ?? (transport === "rpc" ? "json" : undefined);
			if (responsePath && data != null && typeof data === "object") {
				const extracted = getByPath(data, responsePath);
				if (extracted !== undefined) data = extracted;
			}
			if (status < 400) {
				if (compactHomeRead || homeReadProjection === "title")
					data = projectHomeRead(homeReadProjection, data, input);
			}

			// MCP tasks extension linkage (io.modelcontextprotocol/tasks): tools
			// that enqueue a Home run opt in via `_emitTaskLinkage` (home-surface.ts)
			// so the result carries `task: { id: homeRunId, pollWith: "tasks/get" }`.
			// Callers that hit short client timeouts recover the outcome by polling
			// tasks/get — served org-scoped by home-task-handlers.ts.
			if (
				status < 400 &&
				readToolConfigExtension(config, "_emitTaskLinkage") === true &&
				ctx.clientSupportsTasks !== false &&
				isRecord(data)
			) {
				const run = data.run;
				if (isRecord(run) && typeof run.id === "string" && run.id) {
					data = { ...data, task: { id: run.id, pollWith: "tasks/get" } };
				}
			}

			// Governed OS Gadget dispatch: persist the aggregate task-routing row
			// beside the schema-valid API receipt. Tool execution emits its internal
			// marker through the native MCP Task transport; structuredContent never
			// gains a compatibility task field. Admission-only receipts remain
			// synchronous.
			if (
				status < 400 &&
				endpoint === OS_GADGET_RUN_ENDPOINT &&
				ctx.clientSupportsTasks !== false &&
				isRecord(data) &&
				orgId
			) {
				const linked = await linkOsGadgetTask({
					env: ctx.env,
					appId: ctx.app?.id ?? ctx.appId,
					organizationId: orgId,
					toolId: ctx.toolId,
					requestId: ctx.requestId,
					data,
				});
				data = linked.data;
				osGadgetTask = linked.task;
			}

			const dataRecord = isRecord(data) ? data : null;
			const usageRecord =
				dataRecord && isRecord(dataRecord.usage) ? dataRecord.usage : null;
			const rawTokensUsed =
				dataRecord?.tokensUsed ??
				usageRecord?.totalTokens ??
				usageRecord?.total_tokens;
			const tokensUsed =
				typeof rawTokensUsed === "number" &&
				Number.isFinite(rawTokensUsed) &&
				rawTokensUsed >= 0
					? rawTokensUsed
					: undefined;

			return {
				data,
				status,
				...(tokensUsed !== undefined ? { tokensUsed } : {}),
				...(osGadgetTask ? { osGadgetTask } : {}),
			};
		} catch (error) {
			ctx.signal?.throwIfAborted();
			if (error instanceof RestRouteInputError) {
				return { data: { error: error.message }, status: 400 };
			}
			if (
				(error instanceof DOMException && error.name === "AbortError") ||
				(error instanceof Error && error.message.includes("timed out"))
			) {
				log.warn("RPC transport failed", {
					event: "handler.rpc_transport_failed",
					appId: ctx.appId,
					toolName: ctx.toolId,
					...(ctx.traceId ? { traceId: ctx.traceId } : {}),
					...(ctx.executionId ? { executionId: ctx.executionId } : {}),
					outcome: "timeout",
					endpoint,
					durationMs: Date.now() - startedAt,
					timeoutMs: timeout,
					error: contentFreeMcpException(error),
				});
				return {
					data: { error: `Request timed out after ${timeout}ms` },
					status: 408,
				};
			}
			log.warn("RPC transport failed", {
				event: "handler.rpc_transport_failed",
				appId: ctx.appId,
				toolName: ctx.toolId,
				...(ctx.traceId ? { traceId: ctx.traceId } : {}),
				...(ctx.executionId ? { executionId: ctx.executionId } : {}),
				outcome: "unavailable",
				endpoint,
				durationMs: Date.now() - startedAt,
				timeoutMs: timeout,
				error: contentFreeMcpException(error),
			});
			return {
				data: { error: "Tedix API unreachable; retry", retryable: true },
				status: 502,
			};
		} finally {
			clearTimeout(timer);
		}
	}

	private async executeExternal(
		input: Record<string, unknown>,
		ctx: ToolExecutionContext<ToolConfig>,
		config: ToolConfig,
		endpoint: string,
	): Promise<RpcToolResult> {
		return executeExternalTransport(input, ctx, config, endpoint, {
			fetchConnectionToken: this.fetchConnectionToken.bind(this),
			fetchOrgConnectionToken: this.fetchOrgConnectionToken.bind(this),
		});
	}

	private fetchConnectionToken(
		...args: Parameters<typeof fetchConnectionToken>
	): ReturnType<typeof fetchConnectionToken> {
		return fetchConnectionToken(...args);
	}

	private fetchOrgConnectionToken(
		...args: Parameters<typeof fetchOrgConnectionToken>
	): ReturnType<typeof fetchOrgConnectionToken> {
		return fetchOrgConnectionToken(...args);
	}

	buildStructuredContent(
		result: RpcToolResult,
		ctx: ToolExecutionContext<ToolConfig>,
	): Record<string, unknown> {
		return buildStructuredContent(result, ctx);
	}

	buildTextContent(
		result: RpcToolResult,
		ctx: ToolExecutionContext<ToolConfig>,
	): string {
		return buildTextContent(
			result,
			ctx,
			this.buildStructuredContent.bind(this),
		);
	}
}

// =============================================================================
// singleton instance
// =============================================================================

/**
 * Create the tool handler.
 *
 * Previously this went through a ToolHandlerRegistry class that mapped
 * type strings to handler instances. With only one handler type ("rpc"),
 * the registry was unnecessary indirection. Now we just export the handler
 * directly and use it in McpAgent.
 */
export function createToolHandler(): ToolHandler {
	return new ToolHandler();
}
