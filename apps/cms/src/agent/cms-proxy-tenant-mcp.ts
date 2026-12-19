import {
	Client,
	ProtocolError,
	SdkError,
	SdkErrorCode,
	SdkHttpError,
	StreamableHTTPClientTransport,
	UnsupportedProtocolVersionError,
} from "@modelcontextprotocol/client";
import { isJwt } from "./cms-proxy-auth";
import {
	cmsApiBaseUrl,
	type CmsProxyContext,
	type ToolResult,
} from "./cms-proxy-runtime";
import {
	hasTenantMcpCredential,
	tenantMcpError,
} from "./cms-proxy-tenant-mcp-credential";
import {
	forgetTenantMcpEra,
	rememberedTenantMcpEra,
	rememberTenantMcpEra,
} from "./cms-proxy-tenant-mcp-era";

// ---------------------------------------------------------------------------
// Native tenant MCP forwarding
//
// Emdash serves a stateless MCP server at {slug}.cms.{domain}/_emdash/api/mcp.
// Upstream middleware makes that endpoint bearer-token-only: session and
// external auth are never consulted for it (emdash core
// astro/middleware/auth.ts, MCP_ENDPOINT_PATH branch), so the only credential
// that works is an Emdash PAT/OAuth token. cms_provision_service_key
// bootstraps and stores that PAT per org.
// ---------------------------------------------------------------------------

const TENANT_MCP_TIMEOUT_MS = 30_000;
const TENANT_MCP_CLIENT_INFO = {
	name: "tedix-cms-site-builder",
	version: "1.0.0",
};

const observedEmdashMcpTenants = new Set<string>();
const MAX_OBSERVED_EMDASH_MCP_TENANTS = 128;

function recordEmdashMcpProtocolUse(orgSlug: string, client: Client): void {
	if (observedEmdashMcpTenants.has(orgSlug)) return;
	if (observedEmdashMcpTenants.size >= MAX_OBSERVED_EMDASH_MCP_TENANTS) return;
	observedEmdashMcpTenants.add(orgSlug);
	console.info(
		JSON.stringify({
			event: "cms_emdash_mcp_protocol_use",
			provider: "emdash",
			protocolVersion: client.getNegotiatedProtocolVersion(),
			protocolEra: client.getProtocolEra(),
			organizationSlug: orgSlug,
			adapter: "tenant_native_mcp",
		}),
	);
}

/**
 * Forward one tool call to the tenant's native, stateless Emdash MCP server.
 *
 * The Site Builder request is already tenant-authorized. The inner hop must use a
 * stored Emdash PAT because the native MCP endpoint is bearer-only upstream.
 * CMS_DISPATCH remains the network trust path.
 *
 * One SDK v2 client negotiates the era (`server/discover`, falling back to the
 * 2025 `initialize` handshake), seeded with the tenant's remembered verdict.
 * `tools/call` is sent exactly once: input_required auto-fulfilment is off, and
 * the explicit tool definition disables the SDK's `-32020` list-and-resend.
 * A failure before `tools/call` is reported as CMS_MCP_DISCOVERY_FAILED, which
 * lets read callers recover through REST after a 401.
 */
type TenantMcpRequestOptions = { signal: AbortSignal; timeout: number };

async function withTenantMcpSession(
	ctx: CmsProxyContext,
	operation: (
		client: Client,
		options: TenantMcpRequestOptions,
	) => Promise<ToolResult>,
): Promise<ToolResult> {
	if (!hasTenantMcpCredential(ctx)) {
		return tenantMcpError(
			"UNAUTHORIZED",
			"Native tenant MCP forwarding requires an Emdash service PAT; run cms_provision_service_key first",
		);
	}

	const url = `${cmsApiBaseUrl(ctx)}/mcp`;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TENANT_MCP_TIMEOUT_MS);
	const client = new Client(TENANT_MCP_CLIENT_INFO, {
		versionNegotiation: { mode: "auto" },
		inputRequired: { autoFulfill: false },
	});
	const transport = new StreamableHTTPClientTransport(new URL(url), {
		requestInit: {
			headers: { Authorization: `Bearer ${ctx.serviceApiKey}` },
		},
		fetch: (input, init) => {
			// Emdash's endpoint is stateless and answers the standalone SSE GET
			// with 405 after a full auth pass; answer it locally instead.
			if (init?.method === "GET") {
				return Promise.resolve(new Response(null, { status: 405 }));
			}
			const request = new Request(input, {
				...init,
				signal: controller.signal,
			});
			return ctx.cmsDispatch ? ctx.cmsDispatch.fetch(request) : fetch(request);
		},
	});
	const requestOptions = {
		signal: controller.signal,
		timeout: TENANT_MCP_TIMEOUT_MS,
	};
	const prior = rememberedTenantMcpEra(url);
	let stage: "connect" | "call" = "connect";
	try {
		await client.connect(transport, {
			...requestOptions,
			...(prior ? { prior } : {}),
		});
		rememberTenantMcpEra(url, client);
		recordEmdashMcpProtocolUse(ctx.orgSlug, client);
		stage = "call";
		const result = await operation(client, requestOptions);
		if (!Array.isArray(result.content)) {
			return tenantMcpError(
				"CMS_MCP_INVALID_RESPONSE",
				"Tenant MCP returned no tool result",
			);
		}
		// Tenant tool output cannot attest that no call was dispatched.
		if (result._meta) delete result._meta.credentialFailureBeforeDispatch;
		return result as ToolResult;
	} catch (error) {
		// A JSON-RPC error answering tools/call says nothing about the era.
		if (stage === "connect" || !(error instanceof ProtocolError)) {
			forgetTenantMcpEra(url);
		}
		return tenantMcpFailure(stage, error, controller.signal.aborted);
	} finally {
		clearTimeout(timer);
		await client.close().catch(() => {});
	}
}

export async function callTenantMcpTool(
	ctx: CmsProxyContext,
	toolName: string,
	args: Record<string, unknown>,
): Promise<ToolResult> {
	return withTenantMcpSession(
		ctx,
		(client, options) =>
			client.callTool(
				{ name: toolName, arguments: args },
				{
					...options,
					toolDefinition: { name: toolName, inputSchema: { type: "object" } },
				},
			) as Promise<ToolResult>,
	);
}

export async function listTenantMcpTools(
	ctx: CmsProxyContext,
): Promise<ToolResult> {
	if (
		ctx.humanAuthRequired ||
		(ctx.forwardedAuth && isJwt(ctx.forwardedAuth))
	) {
		return tenantMcpError(
			"CMS_MCP_HUMAN_METADATA_UNAVAILABLE",
			"Native tool metadata was not inspected: this human session cannot use the tenant service PAT",
		);
	}
	return withTenantMcpSession(ctx, async (client, options) => {
		const result = await client.listTools(undefined, options);
		return {
			content: [{ type: "text", text: JSON.stringify(result) }],
			...{ structuredContent: result },
		};
	});
}

function tenantMcpFailure(
	stage: "connect" | "call",
	error: unknown,
	aborted: boolean,
): ToolResult {
	if (
		aborted ||
		(error instanceof Error && error.name === "AbortError") ||
		(error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)
	) {
		return tenantMcpError(
			"CMS_MCP_REQUEST_FAILED",
			"Tenant MCP request timed out",
		);
	}
	if (error instanceof UnsupportedProtocolVersionError) {
		return tenantMcpError(
			"CMS_MCP_PROTOCOL_UNSUPPORTED",
			`Tenant MCP offers no protocol revision this client supports: ${error.message}`,
		);
	}
	if (error instanceof SdkHttpError) {
		const text = error.data.text;
		const detail = typeof text === "string" ? text.slice(0, 400) : "";
		if (stage === "connect" && error.status === 401) {
			const result = tenantMcpError(
				"CMS_MCP_DISCOVERY_FAILED",
				`Tenant MCP discovery failed (401)${detail ? `: ${detail}` : ""}`,
			);
			result._meta = { ...result._meta, credentialFailureBeforeDispatch: true };
			return result;
		}
		return stage === "connect"
			? tenantMcpError(
					"CMS_MCP_DISCOVERY_FAILED",
					`Tenant MCP discovery failed (${error.status})${detail ? `: ${detail}` : ""}`,
				)
			: tenantMcpError(
					"CMS_MCP_HTTP_ERROR",
					`Tenant MCP returned ${error.status}${detail ? `: ${detail}` : ""}`,
				);
	}
	if (error instanceof ProtocolError) {
		return tenantMcpError(
			stage === "connect"
				? "CMS_MCP_DISCOVERY_FAILED"
				: "CMS_MCP_PROTOCOL_ERROR",
			`${error.message} (JSON-RPC ${error.code})`,
		);
	}
	return tenantMcpError(
		"CMS_MCP_REQUEST_FAILED",
		error instanceof Error ? error.message : String(error),
	);
}
