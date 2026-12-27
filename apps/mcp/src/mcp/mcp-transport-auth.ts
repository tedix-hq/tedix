import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	isPlatformTrustedCaller,
	resolveCallerTrustTier,
} from "@tedix/mcp-shared/auth/caller-trust";
import { outboundTraceMeta } from "@tedix/mcp-shared/trace-context";
import { cmsSiteHeaders } from "@tedix/worker-kit/request-auth";
import {
	connectionCredentialReceipt,
	type ForwardedConnectionCredential,
} from "./credential-errors";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import type { fetchConnectionToken } from "./handler-connection-credentials";
import { applyMcpCustomHeaders } from "./handler-external-request";
import {
	getTedixManagedTediHost,
	resolveManagedMcpAuthHeaders,
} from "./managed-mcp-auth";
import {
	applyMcpUpstreamConnectionAuth,
	forwardMcpConnectionToken,
	resolveMcpConnectionToken,
} from "./mcp-transport-auth-credentials";
import {
	applyPlatformServiceAuthHeaders,
	applyToolGatewayAuthHeader,
} from "./mcp-transport-auth-headers";
import type { McpTransportAuth } from "./mcp-transport-auth-types";
import type { McpTransportEndpoint } from "./mcp-transport-endpoint";
import { applyInternalTediHeaders } from "./mcp-transport-tedi-headers";
import {
	readToolConfigExtension,
	readToolConfigString,
	readToolSite,
} from "./tool-config-extensions";
import { applyWorkflowExecutionHeaders } from "./workflow-execution-headers";

export async function resolveMcpTransportAuth(
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	endpoint: McpTransportEndpoint,
	params: Record<string, unknown>,
	credentials: { fetchConnectionToken: typeof fetchConnectionToken },
	isDev: boolean,
): Promise<RpcToolResult | McpTransportAuth> {
	const {
		mcpServerUrl,
		mcpToolName,
		serviceBinding,
		managedMcpUrl,
		toolGateway,
	} = endpoint;
	const aggregateTediRemoteName = readToolConfigExtension(
		config,
		"_aggregateTediRemoteName",
	);
	let verifiedPolicyToken: McpTransportAuth["verifiedPolicyToken"];
	let forwardedCredential: ForwardedConnectionCredential | undefined;
	let probeCredential: McpTransportAuth["probeCredential"];
	let selectedCredential: McpTransportAuth["selectedCredential"];

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
	};
	const managedTediHost = getTedixManagedTediHost(mcpServerUrl);
	const usesInternalTediServiceBinding = Boolean(
		serviceBinding && managedTediHost,
	);
	if (
		ctx.noFunds &&
		(mcpToolName === "run_tedi_turn" ||
			aggregateTediRemoteName === "run_tedi_turn") &&
		!usesInternalTediServiceBinding
	) {
		return {
			data: {
				error: "Restricted tedi turns require the internal service binding",
			},
			status: 403,
		};
	}
	const usesModernOnlyDocsServiceBinding = Boolean(
		serviceBinding && serviceBinding === ctx.env.DOCS,
	);
	// The tedi runtime trusts service-binding callers for identity, so the
	// gateway decides here whether this caller may reach the target tedi at
	// all and how far it is trusted to steer the turn. Target organization is
	// hydrated from D1 (`_aggregateTediOrgId`), never from caller input.
	const targetTediOrgId = readToolConfigString(config, "_aggregateTediOrgId");
	const callerTrustTier = resolveCallerTrustTier(
		ctx.callerIdentity,
		targetTediOrgId,
	);
	if (
		usesInternalTediServiceBinding &&
		targetTediOrgId &&
		callerTrustTier === "foreign" &&
		!isPlatformTrustedCaller(ctx.callerIdentity)
	) {
		return {
			data: {
				error:
					"This tedi belongs to another organization. Only members of its organization or a platform operator may call it.",
			},
			status: 403,
		};
	}
	if (serviceBinding && managedTediHost) {
		applyInternalTediHeaders(
			headers,
			ctx,
			config,
			mcpToolName,
			managedTediHost,
			callerTrustTier,
		);
	}

	// CMS and docs each serve every tenant and pick the site from this header.
	// No other upstream receives it.
	const site =
		serviceBinding &&
		(serviceBinding === ctx.env.CMS || serviceBinding === ctx.env.DOCS)
			? readToolSite(config, ctx.connectionLabel)
			: undefined;
	if (site) Object.assign(headers, cmsSiteHeaders(site));

	// Credential label, kept with an upstream task so a later poll selects the
	// same credential.
	const forwardLabel =
		(readToolConfigExtension(config, "_aggregateConnectionLabel") as
			| string
			| undefined) ?? ctx.connectionLabel;

	// Managed MCP auth is only needed for remote managed MCP endpoints. Tedix
	// tedi MCP calls routed through TEDI_SERVICE are authenticated by the
	// service-binding headers above, so they do not require per-tedi AIH
	// registration or an mcpCredentials lookup.
	if (managedMcpUrl && !usesInternalTediServiceBinding) {
		const aggregateTediId = readToolConfigExtension(config, "_aggregateTediId");
		const aggregateTediOrgId = readToolConfigExtension(
			config,
			"_aggregateTediOrgId",
		);
		Object.assign(
			headers,
			await resolveManagedMcpAuthHeaders({
				serverUrl: mcpServerUrl,
				env: ctx.env,
				tediId:
					typeof aggregateTediId === "string"
						? aggregateTediId
						: (ctx.callerIdentity?.tediId ?? null),
				orgId:
					typeof aggregateTediOrgId === "string"
						? aggregateTediOrgId
						: (ctx.app.organizationId ??
							ctx.callerIdentity?.organizationId ??
							null),
			}),
		);
	} else if (serviceBinding && ctx.env.PLATFORM_SERVICE_TOKEN) {
		applyPlatformServiceAuthHeaders(
			headers,
			ctx,
			serviceBinding,
			mcpToolName,
			ctx.env.PLATFORM_SERVICE_TOKEN,
		);
		// First-party services authenticate this hop with the platform token, so a
		// tenant provider credential cannot replace Authorization. Docs may still
		// need the caller tenant's governed Git credential for a private checkout.
		// Resolve it at the gateway and forward it on a dedicated internal header;
		// it never enters MCP arguments, Workflow state, D1, or build metadata.
		if (
			serviceBinding === ctx.env.DOCS &&
			config.auth?.type === "connection" &&
			config.auth.connectionId
		) {
			const credential = await resolveMcpConnectionToken(
				ctx,
				config.auth,
				config.auth.connectionId,
				params,
				forwardLabel,
				credentials.fetchConnectionToken,
			);
			if (!("token" in credential)) return credential;
			forwardedCredential = forwardMcpConnectionToken(
				headers,
				config.auth,
				"X-Tedix-Provider-Authorization",
				credential,
			);
		}
	} else if (config.auth && !toolGateway) {
		if (config.auth.type === "connection" && config.auth.connectionId) {
			const auth = await applyMcpUpstreamConnectionAuth(
				headers,
				ctx,
				config.auth,
				config.auth.connectionId,
				params,
				forwardLabel,
				credentials.fetchConnectionToken,
				isDev,
			);
			if (!("forwardedCredential" in auth)) return auth;
			({
				forwardedCredential,
				selectedCredential,
				probeCredential,
				verifiedPolicyToken,
			} = auth);
		} else if (config.auth.type === "header" && config.auth.value) {
			const headerName = config.auth.header ?? "Authorization";
			headers[headerName] = config.auth.value;
		}
	}

	if (serviceBinding && managedTediHost) {
		headers["X-Tedix-Host"] = managedTediHost;
		headers["X-Service-Binding"] = "true";
		const orgId = ctx.app.organizationId ?? ctx.callerIdentity?.organizationId;
		if (orgId) {
			headers["X-Tedix-Org-Id"] = orgId;
		}
	}

	// W3C/SEP-414 trace propagation: one trace context for this outbound hop,
	// shared by the HTTP headers (HTTP transport) and request `_meta` (SEP-414,
	// for MCP servers that read trace context from `params._meta`).
	const outboundTrace = outboundTraceMeta(ctx.traceId, ctx.tracestate);
	const outboundTraceparent = outboundTrace.traceparent;
	if (outboundTraceparent) {
		headers.traceparent = outboundTraceparent;
	}
	if (outboundTrace.tracestate) {
		headers.tracestate = outboundTrace.tracestate;
	}
	// Tedix-private x-mcp-header: config-declared custom headers (upstream mcp).
	applyMcpCustomHeaders(headers, config, params);
	applyWorkflowExecutionHeaders(headers, ctx.callerIdentity, {
		includeTedixProvenance: Boolean(serviceBinding || managedMcpUrl),
		operationKey: ctx.operationIdempotencyKey,
	});
	if (toolGateway) {
		applyToolGatewayAuthHeader(headers, toolGateway);
	}
	const credentialReceipt = connectionCredentialReceipt(
		forwardedCredential,
		headers,
	);
	if (
		ctx.requestedConnectionInstanceId &&
		credentialReceipt?.connectionInstanceId !==
			ctx.requestedConnectionInstanceId
	)
		return {
			status: 403,
			data: {
				error:
					"Could not verify the selected account. No provider request was sent.",
			},
		};

	return {
		kind: "authorized",
		headers,
		managedTediHost,
		usesInternalTediServiceBinding,
		usesModernOnlyDocsServiceBinding,
		callerTrustTier,
		forwardLabel,
		forwardedCredential,
		probeCredential,
		selectedCredential,
		verifiedPolicyToken,
		credentialReceipt,
		outboundTrace,
		outboundTraceparent,
	};
}
