import {
	DOCS_TOOL_SCOPES,
	type DocsToolName,
} from "@tedix/api-contract/contracts/docs-tool-scopes";
import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connection-credentials";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	isPlatformTrustedCaller,
	resolveCallerTrustTier,
} from "@tedix/mcp-shared/auth/caller-trust";
import { outboundTraceMeta } from "@tedix/mcp-shared/trace-context";
import { normalizeCallerIdentity } from "./caller-identity-resolution";
import {
	getClientCredentialsCacheKey,
	resolveClientCredentialsToken,
} from "./credential-cache";
import {
	buildCredentialErrorData,
	buildCredentialRecovery,
	connectionCredentialReceipt,
	credentialFailureStatus,
	type ForwardedConnectionCredential,
} from "./credential-errors";
import { selectedConnectionInstanceId } from "./credential-identity";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import type { fetchConnectionToken } from "./handler-connection-credentials";
import { applyMcpCustomHeaders } from "./handler-external-request";
import {
	getTedixManagedTediHost,
	resolveManagedMcpAuthHeaders,
} from "./managed-mcp-auth";
import type { McpTransportEndpoint } from "./mcp-transport-endpoint";
import { applyInternalTediHeaders } from "./mcp-transport-tedi-headers";
import { matchesTenantPolicyCredential } from "./tenant-policy-credential";
import {
	readToolConfigExtension,
	readToolConfigString,
} from "./tool-config-extensions";
import { applyWorkflowExecutionHeaders } from "./workflow-execution-headers";

export interface McpTransportAuth {
	kind: "authorized";
	headers: Record<string, string>;
	managedTediHost: ReturnType<typeof getTedixManagedTediHost>;
	usesInternalTediServiceBinding: boolean;
	usesModernOnlyDocsServiceBinding: boolean;
	callerTrustTier: ReturnType<typeof resolveCallerTrustTier>;
	forwardLabel: string | undefined;
	forwardedCredential: ForwardedConnectionCredential | undefined;
	probeCredential: SelectedConnectionCredential | undefined;
	selectedCredential: SelectedConnectionCredential | undefined;
	verifiedPolicyToken: string | undefined;
	credentialReceipt: ReturnType<typeof connectionCredentialReceipt>;
	outboundTrace: ReturnType<typeof outboundTraceMeta>;
	outboundTraceparent: string | undefined;
}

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
	let verifiedPolicyToken: string | undefined;
	let forwardedCredential: ForwardedConnectionCredential | undefined;
	let probeCredential: SelectedConnectionCredential | undefined;
	let selectedCredential: typeof probeCredential;

	// Build headers — resolve auth from Descope Token Vault if configured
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
			managedTediHost,
			callerTrustTier,
		);
	}

	// Forward connection label as a routing hint to upstream MCP servers
	// (independent of auth path). Used by multi-tenant upstreams like
	// builder.tedix.dev/mcp to dispatch to the right org's isolate. Comes
	// either from this tool's _aggregateConnectionLabel (set by
	// aggregateAndPrefixTools when the tool was loaded from a materialized
	// tenant/project app) or from the inbound request's own header.
	const forwardLabel =
		(readToolConfigExtension(config, "_aggregateConnectionLabel") as
			| string
			| undefined) ?? ctx.connectionLabel;
	if (forwardLabel) {
		headers["X-Tedix-Connection-Label"] = forwardLabel;
	}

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
		headers.Authorization = `Bearer ${ctx.env.PLATFORM_SERVICE_TOKEN}`;
		if (
			serviceBinding === ctx.env.CMS &&
			(ctx.callerIdentity?.scopes?.includes("mcp:content.admin") ||
				(ctx.callerIdentity?.scopes?.includes("mcp:content.write") &&
					ctx.callerIdentity?.scopes?.includes("mcp:settings.admin")))
		) {
			// CMS trusts this edge-resolved capability only on its
			// PLATFORM_SERVICE_TOKEN path, after tenant routing is authorized.
			headers["X-Tedix-Cms-Maintenance-Authorized"] = "true";
		}
		if (
			serviceBinding === ctx.env.DOCS &&
			Object.hasOwn(DOCS_TOOL_SCOPES, mcpToolName)
		) {
			const delegatedScope = DOCS_TOOL_SCOPES[mcpToolName as DocsToolName];
			if (delegatedScope) {
				headers["X-Tedix-Delegated-Scope"] = delegatedScope;
			}
		}
		// Forward the user's original JWT so the upstream service can proxy
		// authenticated calls to third-party services (e.g., CMS User Workers).
		if (
			ctx.bearerToken &&
			(ctx.callerIdentity?.authType === "oauth" ||
				ctx.callerIdentity?.authType === "user" ||
				ctx.callerIdentity?.authType === "external_agent" ||
				(serviceBinding === ctx.env.CMS &&
					ctx.callerIdentity?.authType === "service" &&
					ctx.callerIdentity.kernel === true &&
					ctx.callerIdentity.scopes?.includes("connections.execute")))
		) {
			headers["X-Forwarded-Authorization"] = `Bearer ${ctx.bearerToken}`;
		}
		if (ctx.callerIdentity) {
			const actor = normalizeCallerIdentity(ctx.callerIdentity);
			headers["X-Tedix-Actor-Type"] = actor.actorType;
			headers["X-Tedix-Actor-Id"] = actor.actorId;
			if (
				serviceBinding === ctx.env.CMS &&
				ctx.callerIdentity.authType === "tedi" &&
				ctx.callerIdentity.tediId &&
				actor.actorType === "tedi" &&
				actor.actorId === ctx.callerIdentity.tediId
			) {
				// Carry the edge-resolved capability profile, as on MCP→API.
				// CMS reads these only after verifying PLATFORM_SERVICE_TOKEN.
				headers["X-Tedix-Tedi-Id"] = ctx.callerIdentity.tediId;
				headers["X-Tedix-Tedi-Scopes"] = (ctx.callerIdentity.scopes ?? []).join(
					" ",
				);
			}
			if (actor.externalAgentSessionId) {
				headers["X-Tedix-Agent-Session-Id"] = actor.externalAgentSessionId;
			}
		}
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
			const effectiveLabel =
				(readToolConfigExtension(config, "_aggregateConnectionLabel") as
					| string
					| undefined) ?? ctx.connectionLabel;
			const credentialResult = await credentials.fetchConnectionToken(
				ctx,
				config.auth.connectionId,
				config.auth.credentialScope ?? config.auth.scope,
				config.auth.scopes,
				effectiveLabel,
				config.auth.credentialPreference,
				params,
			);
			if (!credentialResult.token) {
				return {
					data: buildCredentialErrorData(credentialResult, {
						preference: config.auth.credentialPreference,
						providerId: config.auth.connectionId,
						connectionInstanceId: selectedConnectionInstanceId(ctx),
						scope: config.auth.credentialScope ?? config.auth.scope,
						scopes: config.auth.scopes,
					}),
					status: credentialFailureStatus(credentialResult),
					...(credentialResult.status === 404
						? { credentialMissing: true as const }
						: {}),
					connectionRecovery: buildCredentialRecovery(credentialResult, {
						providerId: config.auth.connectionId,
						connectionInstanceId: selectedConnectionInstanceId(ctx),
						scope: config.auth.credentialScope ?? config.auth.scope ?? "tenant",
						scopes: config.auth.scopes,
					}),
				};
			}
			const finalToken =
				config.auth.encoding === "base64"
					? btoa(credentialResult.token)
					: credentialResult.token;
			const template = config.auth.template ?? "Bearer {token}";
			headers["X-Tedix-Provider-Authorization"] = template.replace(
				"{token}",
				finalToken,
			);
			forwardedCredential = {
				selectedCredential: credentialResult.selectedCredential,
				headerName: "X-Tedix-Provider-Authorization",
				headerValue: headers["X-Tedix-Provider-Authorization"]!,
			};
		}
	} else if (config.auth && !toolGateway) {
		if (config.auth.type === "connection" && config.auth.connectionId) {
			// _aggregateConnectionLabel: set by aggregateAndPrefixTools() for org-wide aggregation.
			const effectiveLabel =
				(readToolConfigExtension(config, "_aggregateConnectionLabel") as
					| string
					| undefined) ?? ctx.connectionLabel;
			const credentialResult = await credentials.fetchConnectionToken(
				ctx,
				config.auth.connectionId,
				config.auth.credentialScope ?? config.auth.scope,
				config.auth.scopes,
				effectiveLabel,
				config.auth.credentialPreference,
				params,
			);
			if (!credentialResult.token) {
				return {
					data: buildCredentialErrorData(credentialResult, {
						preference: config.auth.credentialPreference,
						providerId: config.auth.connectionId,
						connectionInstanceId: selectedConnectionInstanceId(ctx),
						scope: config.auth.credentialScope ?? config.auth.scope,
						scopes: config.auth.scopes,
					}),
					status: credentialFailureStatus(credentialResult),
					...(credentialResult.status === 404
						? { credentialMissing: true as const }
						: {}),
					connectionRecovery: buildCredentialRecovery(credentialResult, {
						providerId: config.auth.connectionId,
						connectionInstanceId: selectedConnectionInstanceId(ctx),
						scope: config.auth.credentialScope ?? config.auth.scope ?? "tenant",
						scopes: config.auth.scopes,
					}),
				};
			}

			selectedCredential = credentialResult.selectedCredential;
			if (ctx.expectedPolicyCredential) {
				const expected = ctx.expectedPolicyCredential;
				if (
					!matchesTenantPolicyCredential(
						expected,
						credentialResult.selectedCredential,
						expected.accountRevisionDigest ?? "",
					)
				)
					return {
						status: 403,
						data: {
							error: "Selected account no longer matches the reviewed policy",
						},
					};
				verifiedPolicyToken = credentialResult.token;
			}
			if (ctx.prepareIdentityProbe || ctx.expectedPolicyProbe) {
				if (!credentialResult.selectedCredential)
					return {
						status: 403,
						data: { error: "Verified connection identity unavailable" },
					};
				if (
					(ctx.prepareIdentityProbe?.requireTenantCredential ||
						ctx.expectedPolicyProbe?.requireTenantCredential) &&
					(credentialResult.selectedCredential.scope !== "tenant" ||
						credentialResult.selectedCredential.organizationId !==
							ctx.callerIdentity?.organizationId)
				)
					return {
						status: 403,
						data: {
							error:
								"Machine identity proof requires an organization credential",
						},
					};
				probeCredential = credentialResult.selectedCredential;
				if (ctx.expectedPolicyProbe)
					verifiedPolicyToken = credentialResult.token;
			}
			let token = credentialResult.token;

			if (config.auth.clientCredentials?.tokenUrl) {
				const ccCacheKey = getClientCredentialsCacheKey(
					ctx.callerIdentity?.tediId ??
						ctx.callerIdentity?.organizationId ??
						"",
					config.auth.connectionId,
					config.auth.clientCredentials.tokenUrl,
					effectiveLabel,
				);
				const result = await resolveClientCredentialsToken(
					credentialResult.token,
					config.auth.clientCredentials.tokenUrl,
					config.auth.clientCredentials.grantType ?? "client_credentials",
					ccCacheKey,
					isDev,
				);
				if (!result.token) {
					return {
						data: {
							error: result.error ?? "Client credentials exchange failed",
						},
						status: 401,
					};
				}
				token = result.token;
			}

			const headerName = config.auth.header ?? "Authorization";
			const template = config.auth.template ?? "Bearer {token}";
			const finalToken =
				config.auth.encoding === "base64" ? btoa(token) : token;
			headers[headerName] = template.replace("{token}", finalToken);
			forwardedCredential = {
				selectedCredential: credentialResult.selectedCredential,
				headerName,
				headerValue: headers[headerName]!,
			};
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
	});
	if (toolGateway) {
		// Only the policy-declared credential may reach the org gateway — any
		// header another path staged under the same name is replaced, never
		// merged into a comma-joined value.
		for (const key of Object.keys(headers))
			if (key.toLowerCase() === toolGateway.authHeader) delete headers[key];
		headers[toolGateway.authHeader] =
			toolGateway.authHeader === "authorization"
				? `Bearer ${toolGateway.credential}`
				: toolGateway.credential;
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
