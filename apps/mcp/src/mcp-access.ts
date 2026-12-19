import { delegatedWorkToolDenied } from "@tedix/auth/delegated-mcp-token";
import { gatewayAuthError } from "./gateway-auth-error";
import { hasScope, toolToScope } from "@tedix/mcp-shared/auth/scopes";
import { collectAdvertisedScopes } from "@tedix/api-contract/utils/mcp-scope-catalog";
import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import { type MultiOrgMcpSelection } from "./human-mcp-grant";
import {
	extractRequiredScopes,
	shouldEnforceMcpToolScopes,
} from "./mcp-tool-scopes";
import { jwtTenantMatchesApp } from "./lib/tenant-match";
import { contentFreeMcpException, createMcpLogger } from "./log";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import { type McpAccessDenialReason } from "./mcp/security-decision";
import type { ResolvedApp } from "./resolution-types";
import { readBoundedJson } from "@tedix/mcp-shared/transport-body";
import { readJsonRpcBody } from "./json-rpc-envelope";
import { withNativeCatalogTools } from "./mcp/native-catalog-tools";
import { mcpPlatformHosts } from "./platform-hosts";
import {
	clientReadsToolScopeChallenge,
	insufficientScopeChallenge,
	MCP_WWW_AUTHENTICATE_META_KEY,
	scopeChallengeScopeList,
} from "./mcp/scope-challenge";

/**
 * Request-level MCP access gate (`enforceMcpAccess`): origin, authentication,
 * tenant match and the edge tool-scope check that runs before dispatch. See
 * apps/mcp/AGENTS.md for which gate owns a tool.
 */

const log = createMcpLogger("mcp.router");

function shouldEnforceTenantMatchForOAuth(
	headers: Pick<Headers, "get">,
	payload: { entityType?: unknown } | null,
): boolean {
	if (headers.get("x-tedix-auth-type") !== "oauth") return false;
	if (headers.get("x-tedix-auth-credential-mode") === "aih-m2m") {
		return false;
	}
	return payload?.entityType !== "tedi";
}

// =============================================================================
// policy-based scope extraction
// =============================================================================

/**
 * Extract required scopes for a single tools/call request using Descope policy
 * mode. The required scope is derived from the tool name with the mcp:<tool.name>
 * convention; JSON-RPC batches are rejected by the transport before dispatch.
 */
async function extractPolicyRequiredScopes(
	request: Request,
	mcpConfig?: Record<string, unknown>,
): Promise<string[] | undefined> {
	const toolName = await extractMcpToolCallName(request);
	if (toolName) {
		if (toolName === "code" && mcpConfig?.codeMode === true) {
			// Code Mode authorizes each inner provider call with concrete
			// tool scopes. Requiring an outer mcp:code scope would make Descope
			// policies grant a synthetic scope that has no runtime meaning.
			return undefined;
		}
		return [toolToScope(toolName)];
	}

	return undefined;
}

export async function extractMcpToolCallName(
	request: Request,
): Promise<string | undefined> {
	const contentType = request.headers.get("Content-Type") ?? "";
	if (request.method !== "POST" || !contentType.includes("application/json")) {
		return undefined;
	}

	try {
		const body = (await readJsonRpcBody(request)) as {
			method?: string;
			params?: { name?: string };
		} | null;
		return body?.method === "tools/call" ? body.params?.name : undefined;
	} catch {
		return undefined;
	}
}

/**
 * A JSON-RPC notification (no `id`) such as `notifications/roots/list_changed`.
 * Without a caller the gateway drops it, so it needs no OAuth challenge.
 */
async function isJsonRpcNotification(request: Request): Promise<boolean> {
	const contentType = request.headers.get("Content-Type") ?? "";
	if (request.method !== "POST" || !contentType.includes("application/json"))
		return false;
	const body = await readJsonRpcBody(request);
	return (
		typeof body?.method === "string" &&
		body.method.startsWith("notifications/") &&
		!("id" in body)
	);
}

export async function enforceMcpAccess(params: {
	request: Request;
	hostname: string;
	resolvedApp: ResolvedApp;
	env: CloudflareEnv;
	oauthJwtPayload: unknown;
	/** Only populated by the per-request live multi-org grant verifier. */
	multiOrgSelection?: MultiOrgMcpSelection | null;
	isDev: boolean;
}): Promise<{
	response: Response;
	/** Null when the gateway answered without denying anything. */
	reason: McpAccessDenialReason | null;
} | null> {
	const {
		request,
		hostname,
		resolvedApp,
		env,
		oauthJwtPayload,
		multiOrgSelection,
		isDev,
	} = params;
	const { app, metadata } = resolvedApp;
	// The built-in catalog pair is part of the gateway the edge gate checks.
	const tools = withNativeCatalogTools(resolvedApp.tools, app.slug, metadata);
	if (request.headers.get("x-tedix-auth-credential-mode") === "delegated-mcp") {
		const requested = await extractMcpToolCallName(request);
		if (requested && requested !== "code") {
			const tool = tools.find((candidate) => candidate.toolId === requested);
			const namespace = tool
				? resolveMcpToolNamespace(
						tool,
						metadata?.mcpConfig?.codeModeNamespaces as
							| Record<string, string>
							| undefined,
					)
				: (requested.split("__")[0] ?? "");
			if (
				delegatedWorkToolDenied(
					request.headers.get("x-tedix-auth-scopes")?.split(" "),
					requested,
					namespace,
					tool?.config,
					tool?.toolTypeId,
				)
			) {
				return {
					response: new Response(
						JSON.stringify({ error: "delegated_work_tool_denied" }),
						{
							status: 403,
							headers: { "Content-Type": "application/json" },
						},
					),
					reason: "insufficient_scope",
				};
			}
		}
	}
	const mcpAuthMode = metadata?.mcpConfig?.authMode ?? "authenticated";

	if (
		(mcpAuthMode === "authenticated" || mcpAuthMode === "proxy-target") &&
		!request.headers.get("x-tedix-auth-type")
	) {
		// Streamable HTTP answers an accepted notification with 202 and no body.
		// Clients such as Antigravity send them before they hold a token; a 401
		// here starts no sign-in and only repeats the challenge.
		if (await isJsonRpcNotification(request)) {
			return { response: new Response(null, { status: 202 }), reason: null };
		}
		const advertisedScopes = collectAdvertisedScopes({
			mcpConfig: metadata?.mcpConfig,
			tools: tools.map((tool) => ({
				name: tool.toolId,
				description: tool.description ?? undefined,
			})),
		});
		// Point at the metadata wherever well-known.ts serves it: explicit
		// protected-resource metadata (the Connect gateway) or advertised scopes.
		const hasOAuth =
			advertisedScopes.length > 0 ||
			Boolean(metadata?.mcpConfig?.protectedResourceMetadata);
		// Initial authorization leaves the permission choice to human consent.
		const wwwAuth = hasOAuth
			? buildWwwAuthenticate(hostname)
			: 'Bearer realm="MCP"';

		return {
			response: new Response(
				JSON.stringify({
					error: "authentication_required",
					message: "This MCP server requires authentication.",
					...(hasOAuth
						? {}
						: {
								hint: "Send a valid access token as Authorization: Bearer <token>.",
							}),
				}),
				{
					status: 401,
					headers: {
						"Content-Type": "application/json",
						"WWW-Authenticate": wwwAuth,
					},
				},
			),
			reason: "authentication_required",
		};
	}

	if (
		request.headers.get("x-tedix-auth-credential-mode") === "direct-tedi-jwt" &&
		app.organizationId
	) {
		return {
			response: new Response(
				JSON.stringify({
					error: "direct_tedi_jwt_not_allowed",
					message:
						"Tedi access-key JWTs do not directly authorize app MCP servers. Resolve assigned app credentials through the identity provider.",
				}),
				{
					status: 403,
					headers: { "Content-Type": "application/json" },
				},
			),
			reason: "direct_tedi_jwt_not_allowed",
		};
	}

	if (app.organizationId) {
		const payload =
			typeof oauthJwtPayload === "object" && oauthJwtPayload !== null
				? (oauthJwtPayload as { entityType?: unknown })
				: null;
		// Connect authority comes from the verified selected organizations, not
		// the browser session's active tenant. Ordinary app grants retain dct matching.
		const verifiedConnectSelection =
			hostname === mcpPlatformHosts(env).connectHostname &&
			app.slug === "connect" &&
			metadata?.mcpConfig?.multiOrgConsent === true &&
			(multiOrgSelection?.organizations.length ?? 0) > 0;
		const verifiedConnectTarget =
			hostname === mcpPlatformHosts(env).connectHostname &&
			multiOrgSelection?.organizations.some(
				(organization) =>
					organization.organizationId === app.organizationId &&
					organization.gatewaySlug === app.slug,
			) === true;
		if (
			!verifiedConnectSelection &&
			!verifiedConnectTarget &&
			shouldEnforceTenantMatchForOAuth(request.headers, payload)
		) {
			let match: { ok: true } | { ok: false; reason: string };
			try {
				match = await jwtTenantMatchesApp(
					oauthJwtPayload as Parameters<typeof jwtTenantMatchesApp>[0],
					app.organizationId,
					env,
				);
			} catch (error) {
				log.error("Tenant match check failed; denying request", {
					event: "router.tenant_match_failed",
					appId: app.id,
					appSlug: app.slug,
					organizationId: app.organizationId,
					outcome: "denied",
					error: contentFreeMcpException(error),
				});
				match = { ok: false, reason: "tenant_match_check_failed" };
			}
			if (!match.ok) {
				console.warn(
					`[MCP TenantMatch] reject — app=${app.slug} org=${app.organizationId} reason=${match.reason}`,
				);
				return {
					response: new Response(
						JSON.stringify({
							error: "tenant_mismatch",
							message:
								"Your token was issued for a different tenant. Switch to the correct organization in Tedix OS before connecting this MCP server.",
							detail: match.reason,
						}),
						{
							status: 403,
							headers: { "Content-Type": "application/json" },
						},
					),
					reason:
						match.reason === "tenant_match_check_failed"
							? "tenant_match_check_failed"
							: "tenant_mismatch",
				};
			}
		}
	}
	const mcpConfig = metadata?.mcpConfig as Record<string, unknown> | undefined;
	const enforcePolicies = mcpConfig?.enforcePolicies === true;
	const toolScopes = mcpConfig?.toolScopes as
		| Record<string, string[]>
		| undefined;
	if (
		toolScopes ||
		enforcePolicies ||
		// Stored rows only: the built-in pair has its own dispatch-time gate.
		resolvedApp.tools.some((tool) => tool.authRequired)
	) {
		let requiredScopes = enforcePolicies
			? await extractPolicyRequiredScopes(request, mcpConfig)
			: await extractRequiredScopes(request, toolScopes, tools, mcpConfig);
		if (
			!enforcePolicies &&
			requiredScopes?.length === 2 &&
			requiredScopes.includes("connections.execute") &&
			requiredScopes.includes("connections.admin")
		) {
			const { isTenantPolicyEdgeAdmission } =
				await import("./mcp/tenant-edge-policy");
			if (
				await isTenantPolicyEdgeAdmission({
					request,
					app: resolvedApp,
					env,
					multiOrgSelection,
					toolScopes,
				})
			)
				requiredScopes = ["connections.execute"];
		}
		if (requiredScopes && requiredScopes.length > 0) {
			const authType = request.headers.get("x-tedix-auth-type");
			if (!authType) {
				// The stateless transport cannot validate a session that negotiated
				// a tool-result challenge. First authorization uses HTTP 401.
				const challengeScopes =
					mcpAuthMode === "hybrid"
						? scopeChallengeScopeList([], requiredScopes)
						: requiredScopes;
				return {
					response: new Response(
						JSON.stringify({
							error: "authentication_required",
							required_scopes: challengeScopes,
							message: "This tool requires authentication.",
						}),
						{
							status: 401,
							headers: {
								"Content-Type": "application/json",
								// SEP-2350: advertise the scopes this call needs so the
								// client can request them on first authorization instead of
								// discovering the gap one denial at a time.
								"WWW-Authenticate": buildWwwAuthenticate(
									hostname,
									undefined,
									undefined,
									challengeScopes,
								),
							},
						},
					),
					reason: "authentication_required",
				};
			}
			if (shouldEnforceMcpToolScopes(authType)) {
				const tokenScopes = (request.headers.get("x-tedix-auth-scopes") ?? "")
					.split(" ")
					.filter(Boolean);
				const missingScopes = requiredScopes.filter(
					(scope) => !hasScope(tokenScopes, scope),
				);
				if (missingScopes.length > 0) {
					// Clients that replace their grant on re-authorization need the
					// held scopes named alongside the missing ones, and agents that
					// cannot step up need the permission in plain words.
					const challenge = insufficientScopeChallenge({
						hostname,
						heldScopes: tokenScopes,
						missingScopes,
						errorDescription: `Missing scopes: ${missingScopes.join(" ")}`,
					});
					const failure = gatewayAuthError(
						{
							error: "insufficient_scope",
							required_scopes: requiredScopes,
							missing_scopes: missingScopes,
						},
						403,
					);
					// Codex and ChatGPT cannot use the HTTP 403 step-up — it fails
					// their tool call — so they read the same challenge from the
					// tool result's `_meta` instead (Cloudflare src/clients.ts).
					if (
						clientReadsToolScopeChallenge(
							request.headers.get("x-tedix-auth-client-id"),
						)
					) {
						let rpcId: string | number | null = null;
						try {
							const body = (await readBoundedJson(request)) as {
								id?: string | number;
							};
							rpcId = body?.id ?? null;
						} catch {
							/* not JSON-RPC */
						}
						return {
							response: new Response(
								JSON.stringify({
									jsonrpc: "2.0",
									id: rpcId,
									result: {
										content: [
											{
												type: "text",
												text: `${failure.message} ${failure.hint}`,
											},
										],
										structuredContent: failure,
										_meta: {
											[MCP_WWW_AUTHENTICATE_META_KEY]: [challenge],
										},
										isError: true,
									},
								}),
								{
									status: 200,
									headers: {
										"Content-Type": "application/json",
										"WWW-Authenticate": challenge,
									},
								},
							),
							reason: "insufficient_scope",
						};
					}
					return {
						response: new Response(JSON.stringify(failure), {
							status: 403,
							headers: {
								"Content-Type": "application/json",
								// SEP-2350: the `scope` parameter names the scopes
								// already held plus the missing ones so a client that
								// replaces its grant does not drop the held ones.
								"WWW-Authenticate": challenge,
							},
						}),
						reason: "insufficient_scope",
					};
				}
			} else if (authType === "service" && isDev) {
				log.info("Service binding accessing scope-restricted tool", {
					event: "router.service_scope_restricted_tool",
					authType: "service",
					requiredScopes,
				});
			}
		}
	}

	return null;
}
