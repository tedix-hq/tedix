import { TenantMcpBindingSchema } from "@tedix/api-contract/schemas/tenant-mcp-binding";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { GMAIL_PRIVATE_READ_ENDPOINT } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { validateUrl } from "@tedix/ssrf-guard";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import { isTedixManagedMcpUrl } from "./managed-mcp-auth";
import { resolveServiceBinding } from "./service-binding";
import { readToolConfigExtension } from "./tool-config-extensions";
import {
	type ResolvedOrgToolGateway,
	resolveOrgToolGateway,
} from "./tool-gateway";

export interface McpTransportEndpoint {
	kind: "endpoint";
	mcpServerUrl: string;
	mcpToolName: string;
	fetcher: typeof globalThis.fetch;
	serviceBinding: ReturnType<typeof resolveServiceBinding>;
	managedMcpUrl: boolean;
	toolGateway: ResolvedOrgToolGateway | null;
}

export async function resolveMcpTransportEndpoint(
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	isDev: boolean,
): Promise<RpcToolResult | McpTransportEndpoint> {
	const tenantEndpointRequired =
		readToolConfigExtension(config, "tenantMcpEndpointRequired") === true;
	if (tenantEndpointRequired) {
		const binding = TenantMcpBindingSchema.safeParse(
			readToolConfigExtension(config, "_tenantMcpBinding"),
		).data;
		if (
			!binding ||
			binding.endpoint !== config.mcpServerUrl ||
			binding.sourceAppId !== readToolConfigExtension(config, "_sourceAppId") ||
			binding.organizationId !== ctx.app.organizationId ||
			(ctx.callerIdentity?.organizationId &&
				ctx.callerIdentity.organizationId !== binding.organizationId) ||
			config.auth?.type !== "connection" ||
			config.auth.connectionId !== binding.providerId ||
			validateUrl(binding.endpoint)
		)
			return {
				status: 403,
				data: {
					error: "Verified tenant MCP endpoint and provider binding required",
				},
			};
	}
	if (!config.mcpServerUrl || !config.mcpToolName) {
		return {
			data: {
				error: "mcpServerUrl and mcpToolName are required for MCP transport",
			},
			status: 400,
		};
	}
	const mcpToolName = config.mcpToolName;

	// _forwardedQueryParams: inherited from app metadata during materialized
	// tool aggregation. Tenant-scoped apps (e.g. a per-tenant CMS app) append
	// these params to mcpServerUrl so the upstream sees ?org=<tenant> on every
	// request even when the caller's JWT carries a different orgSlug claim.
	let mcpServerUrl = config.mcpServerUrl;
	const forwardedQueryParams = readToolConfigExtension(
		config,
		"_forwardedQueryParams",
	) as Record<string, string> | undefined;
	if (
		!tenantEndpointRequired &&
		forwardedQueryParams &&
		Object.keys(forwardedQueryParams).length > 0
	) {
		try {
			const url = new URL(mcpServerUrl);
			for (const [key, value] of Object.entries(forwardedQueryParams)) {
				if (typeof value === "string") {
					url.searchParams.set(key, value);
				}
			}
			mcpServerUrl = url.toString();
		} catch {
			/* invalid base URL — fall through with original */
		}
	}

	// Service binding: use internal Worker-to-Worker RPC for known internal MCP servers
	const serviceBinding = resolveServiceBinding(mcpServerUrl, ctx.env);
	let fetcher: typeof globalThis.fetch = serviceBinding
		? serviceBinding.fetch.bind(serviceBinding)
		: globalThis.fetch.bind(globalThis);
	if (tenantEndpointRequired) fetcher = refuseRedirectFetch;
	if (
		ctx.requestedConnectionInstanceId &&
		ctx.callerIdentity?.ownerHostSessionId &&
		config.mcpServerUrl === GMAIL_PRIVATE_READ_ENDPOINT
	) {
		if (mcpServerUrl !== GMAIL_PRIVATE_READ_ENDPOINT)
			return {
				status: 403,
				data: {
					error:
						"The selected Gmail account requires the verified Gmail endpoint",
				},
			};
		fetcher = refuseRedirectFetch;
	}
	const managedMcpUrl = isTedixManagedMcpUrl(mcpServerUrl);
	if (
		(ctx.prepareIdentityProbe || ctx.expectedPolicyProbe) &&
		(serviceBinding ||
			config.auth?.type !== "connection" ||
			config.auth.clientCredentials?.tokenUrl ||
			!ctx.env.PLATFORM_SERVICE_TOKEN)
	)
		return {
			status: 403,
			data: { error: "Identity probe unavailable for this connection" },
		};
	if (
		ctx.expectedPolicyCredential &&
		(serviceBinding ||
			config.auth?.type !== "connection" ||
			config.auth.clientCredentials?.tokenUrl)
	)
		return {
			status: 403,
			data: {
				error:
					"Policy credential verification is unavailable for this connection",
			},
		};

	if (!serviceBinding) {
		// SSRF protection — service bindings are trusted Worker-to-Worker RPC
		// and never touch the network. Managed `*.mcp.tedix.dev`-style origins
		// are same-org config, so the internal-host blocklist is relaxed for
		// them (allowInternalHosts), but private-IP/localhost targets and http
		// downgrades stay blocked for these credentialed calls outside dev.
		const urlError = validateUrl(mcpServerUrl, {
			allowHttp: isDev,
			allowInternalHosts: isDev || managedMcpUrl,
		});
		if (urlError) {
			return {
				data: { error: `Invalid MCP server URL: ${urlError}` },
				status: 400,
			};
		}
	}

	// Organization tool gateway (Work 464d6b8c). An organization that
	// published a `tool-gateway` policy pack routes every external upstream
	// call through its own MCP endpoint under its own credential — the
	// gateway owns upstream auth, so the configured tool credential is never
	// fetched or forwarded. Service bindings are first-party Worker hops
	// that never leave the platform. A broken override stops the call;
	// there is no silent platform fallback.
	let toolGateway: ResolvedOrgToolGateway | null = null;
	if (!serviceBinding) {
		const resolution = await resolveOrgToolGateway(ctx);
		if (resolution.kind === "broken")
			return {
				data: {
					error: `Organization tool gateway is not usable: ${resolution.reason}`,
				},
				status: 502,
			};
		if (resolution.kind === "unavailable")
			return {
				data: {
					error: `Organization tool gateway resolution failed: ${resolution.reason}`,
				},
				status: 503,
			};
		if (resolution.kind === "ready") {
			if (tenantEndpointRequired)
				return {
					status: 403,
					data: {
						error:
							"Organization gateway policy prevents direct use of this tenant MCP endpoint",
					},
				};
			toolGateway = resolution.gateway;
			// The change record pins the exact policy revision this call resolved.
			if (ctx.toolGateway)
				ctx.toolGateway.applied = {
					revisionId: toolGateway.revisionId,
					version: toolGateway.version,
					endpoint: toolGateway.endpoint,
				};
			mcpServerUrl = toolGateway.endpoint;
			// The gateway is a credentialed egress target: redirects are answered,
			// never followed, so approval-bound arguments and the org credential
			// can never leak to a redirectee.
			fetcher = async (fetchInput, init) => {
				const response = await globalThis.fetch(fetchInput, {
					...init,
					redirect: "manual",
				});
				if (response.status >= 300 && response.status < 400)
					throw new Error(
						`organization tool gateway attempted a redirect (status ${response.status})`,
					);
				return response;
			};
		}
	}

	return {
		kind: "endpoint",
		mcpServerUrl,
		mcpToolName,
		fetcher,
		serviceBinding,
		managedMcpUrl,
		toolGateway,
	};
}

// Workers reject `redirect: "error"` without a compatibility flag, so a
// credentialed egress answers redirects instead of following them.
const refuseRedirectFetch: typeof globalThis.fetch = async (target, init) => {
	const response = await globalThis.fetch(target, {
		...init,
		redirect: "manual",
	});
	if (response.status >= 300 && response.status < 400)
		throw new Error(
			`MCP endpoint attempted a redirect (status ${response.status})`,
		);
	return response;
};
