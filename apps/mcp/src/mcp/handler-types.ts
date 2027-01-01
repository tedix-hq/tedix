import type { PrivateDraftPreview } from "@tedix/api-contract/schemas/tedi-guest-turn";
import type { AppCapabilities } from "@tedix/api-contract/schemas/app-capabilities";
import type { ExpectedPolicyCredential } from "./tenant-policy-credential";
import type {
	CatalogueTransportCallback,
	NativeProjectionTransportCallback,
} from "@tedix/api-contract/schemas/tools";
import type { DocsFileObservationReceipt } from "@tedix/mcp-shared/read-observation-receipt";
import type { McpTaskStatus } from "@tedix/mcp-shared/tasks";
import type { ConnectionRecovery } from "@tedix/mcp-shared/tool-result";
import type { ApiClient } from "../lib/api-client";
import type { CallerIdentity } from "./caller-identity";
import type { OsGadgetTaskMarker } from "./os-gadget-task";
import type { ProviderIdentityProbeProfile } from "./provider-identity-probe";
import type { ConnectionCredentialReceipt, McpApp } from "./types";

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
	expectedPolicyCredential?: ExpectedPolicyCredential;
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
	/** Key of the approved personal agent operation this call performs. */
	operationIdempotencyKey?: string;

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

export interface RpcToolResult {
	data: unknown;
	status: number;
	credentialReceipt?: ConnectionCredentialReceipt;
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
	/** The remote tool ran and reported this error itself; it is not a transport failure. */
	upstreamAnswered?: true;
	/** Host-generated only; the signed draft link taken out of `data`. */
	draftPreview?: PrivateDraftPreview;
}

/** The pinned org gateway a single call routed through. */
interface ToolGatewayAppliedRoute {
	/** The `policy_packs` revision that answered — the change record pins it. */
	revisionId: string;
	version: number;
	/** The endpoint the call was routed to. Never a credential. */
	endpoint: string;
}

/**
 * Per-call holder handed to the transport and read by the change ledger at
 * append time, so a record names the gateway revision its call pinned.
 */
export interface ToolGatewayRouteState {
	applied?: ToolGatewayAppliedRoute;
}

/**
 * Internal transport marker consumed by `tool-execution.ts` and rewritten by
 * the outer MCP transport into the protocol-native `resultType: "task"`
 * response. Never placed inside structuredContent.
 */
export interface UpstreamTaskMarker {
	taskId: string;
	status: McpTaskStatus;
	createdAt?: string;
	lastUpdatedAt?: string;
	ttlMs: number | null;
	pollIntervalMs: number;
}
