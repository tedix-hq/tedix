import { TenantMcpBindingSchema } from "@tedix/api-contract/schemas/app-mcp-config";
import { GMAIL_PRIVATE_READ_ENDPOINT } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connections";
import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { requiredTediMcpToolScope } from "@tedix/mcp-shared/auth/scopes";
import { outboundTraceMeta } from "@tedix/mcp-shared/trace-context";
import {
	CALLER_TRUST_HEADER,
	isPlatformTrustedCaller,
	resolveCallerTrustTier,
} from "@tedix/mcp-shared/auth/caller-trust";
import { validateUrl } from "@tedix/ssrf-guard";
import { matchesTenantPolicyCredential } from "./tenant-policy-credential";
import { applyMcpCustomHeaders } from "./handler-external-request";
import {
	readToolConfigExtension,
	readToolConfigString,
} from "./tool-config-extensions";
import {
	actingMemberSubject,
	normalizeCallerIdentity,
} from "./caller-identity";
import {
	getTedixManagedTediHost,
	isTedixManagedMcpUrl,
	resolveManagedMcpAuthHeaders,
} from "./managed-mcp-auth";
import { applyWorkflowExecutionHeaders } from "./workflow-execution-headers";
import {
	buildCredentialErrorData,
	buildCredentialRecovery,
	connectionCredentialReceipt,
	credentialFailureStatus,
	type ForwardedConnectionCredential,
} from "./credential-errors";
import {
	getClientCredentialsCacheKey,
	resolveClientCredentialsToken,
} from "./credential-cache";
import { selectedConnectionInstanceId } from "./credential-identity";
import type { fetchConnectionToken } from "./handler-connection-credentials";
import {
	type ResolvedOrgToolGateway,
	resolveOrgToolGateway,
} from "./tool-gateway";
import { resolveServiceBinding } from "./service-binding";
import type { ToolExecutionContext, RpcToolResult } from "./handler";
import { buildOperatorConsentHeader } from "./handler-request-context";
import { delegatedDocsScope } from "./mcp-transport-tedi-tasks";

/** The upstream connection the call and result stages use. */
export type McpTransportConnection = {
	kind: "connected";
	mcpServerUrl: string;
	mcpToolName: string;
	timeout: number;
	fetcher: typeof globalThis.fetch;
	serviceBinding: ReturnType<typeof resolveServiceBinding>;
	managedMcpUrl: boolean;
	toolGateway: ResolvedOrgToolGateway | null;
	params: Record<string, unknown>;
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
};

/**
 * Validates the MCP endpoint, applies the organization tool gateway, builds
 * the upstream params and headers, and selects the forwarded credential.
 * Returns an early result when the call must not reach the upstream.
 */
export async function connectMcpTransport(
	input: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	credentials: { fetchConnectionToken: typeof fetchConnectionToken },
): Promise<RpcToolResult | McpTransportConnection> {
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

	const isDev = ctx.env.ENVIRONMENT === "development";
	const timeout = config.timeout ?? 30000;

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
	let verifiedPolicyToken: string | undefined;
	let forwardedCredential: ForwardedConnectionCredential | undefined;
	let probeCredential: SelectedConnectionCredential | undefined;
	let selectedCredential: typeof probeCredential;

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

	// Build params (same paramMap logic as other transports)
	let params: Record<string, unknown> = { ...config.staticParams };
	if (config.paramMap) {
		for (const [inputKey, targetKey] of Object.entries(config.paramMap)) {
			const value = input[inputKey];
			if (value !== undefined) params[targetKey] = value;
		}
	} else {
		Object.assign(params, input);
	}

	// NOTE: Do not call enforceContextParams() here. MCP transport proxies
	// params directly to external MCP servers (Tavily, Firecrawl, etc.) which
	// reject unknown fields like appId/tediId via strict schema validation.
	// Cross-scope security is handled by the auth layer (connection tokens are
	// org-scoped) — the upstream server never sees our internal identifiers.
	const aggregateTediRemoteName = readToolConfigExtension(
		config,
		"_aggregateTediRemoteName",
	);
	if (typeof aggregateTediRemoteName === "string") {
		// Dynamic import for the same reason as index.ts: the
		// aggregate-tedis tree builds ~130 Zod→JSON schemas at module
		// scope and must stay off the Worker startup path.
		const { buildTediCodeInvocation } = await import("./aggregate-tedis");
		params = {
			code: buildTediCodeInvocation(aggregateTediRemoteName, params),
		};
	}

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
		if (ctx.noFunds) headers["X-Tedix-No-Funds"] = "true";
		headers["X-Tedix-Host"] = managedTediHost;
		headers["X-Service-Binding"] = "true";
		headers[CALLER_TRUST_HEADER] = callerTrustTier;
		const aggregateRemoteName = readToolConfigExtension(
			config,
			"_aggregateTediRemoteName",
		);
		const namespacedRemoteName = ctx.toolId.includes("__")
			? ctx.toolId.slice(ctx.toolId.indexOf("__") + 2)
			: ctx.toolId.includes(":")
				? ctx.toolId.slice(ctx.toolId.lastIndexOf(":") + 1)
				: ctx.toolId.includes(".")
					? ctx.toolId.slice(ctx.toolId.lastIndexOf(".") + 1)
					: null;
		const delegatedToolName =
			typeof aggregateRemoteName === "string"
				? aggregateRemoteName
				: namespacedRemoteName
					? namespacedRemoteName
					: typeof config.mcpToolName === "string"
						? config.mcpToolName
						: ctx.toolId;
		headers["X-Tedix-Tedi-Scopes"] =
			requiredTediMcpToolScope(delegatedToolName);
		headers["X-Tedix-Mcp-Delegated-Tool"] = delegatedToolName;
		// Operator-consent attestation. When this tedi
		// dispatch originates from a skill-workflow run that a human operator
		// started (run row createdBy "user:<descopeUserId>", carried on the
		// authenticated skill-runtime -> mcp hop), attach a gateway-attested
		// consent envelope on this internal service-binding hop — as a header
		// and as params._meta below. Tenant workflow code cannot author
		// either: the bridge builds its headers from host-side props, and this
		// block only fires on the trusted binding. The tedi runtime decides
		// what the attestation authorizes; the gateway only vouches for who
		// started the run. Prompt text claiming consent stays worthless.
		const consent = buildOperatorConsentHeader(ctx.callerIdentity);
		if (consent) {
			headers["X-Tedix-Operator-Consent"] = consent;
			console.log(
				`[MCP] operator-consent attached: run=${ctx.callerIdentity?.skillRunId} createdBy=${ctx.callerIdentity?.skillRunCreatedBy} tedi=${managedTediHost}`,
			);
		}
		const aggregateTediOrgId = readToolConfigExtension(
			config,
			"_aggregateTediOrgId",
		);
		const orgId =
			typeof aggregateTediOrgId === "string"
				? aggregateTediOrgId
				: (ctx.app.organizationId ?? ctx.callerIdentity?.organizationId);
		if (orgId) {
			headers["X-Tedix-Org-Id"] = orgId;
		}
		// The tedi applies this member's monthly credit cap to the turn's model
		// calls. Only the edge-verified person (or Home acting for them) counts.
		const actingMember = actingMemberSubject(ctx.callerIdentity);
		if (actingMember) headers["X-Tedix-Acting-User"] = actingMember;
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
		if (serviceBinding === ctx.env.DOCS) {
			const delegatedScope = delegatedDocsScope(config.mcpToolName);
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

	if (ctx.traceId) {
		headers["X-Trace-Id"] = ctx.traceId;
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

	if (isDev) {
		console.log(
			`[mcp-handler] Proxying to ${mcpServerUrl} tool=${mcpToolName}`,
		);
	}

	return {
		kind: "connected",
		mcpServerUrl,
		mcpToolName,
		timeout,
		fetcher,
		serviceBinding,
		managedMcpUrl,
		toolGateway,
		params,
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
