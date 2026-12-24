import { delegatedWorkToolDenied } from "@tedix/auth/delegated-mcp-token";
import { collectAdvertisedScopes } from "@tedix/api-contract/utils/mcp-scope-catalog";
import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import type { MultiOrgMcpSelection } from "./human-mcp-grant-cache";
import { jwtTenantMatchesApp } from "./lib/tenant-match";
import { contentFreeMcpException, createMcpLogger } from "./log";
import { enforceMcpAccessScopes } from "./mcp-access-scopes";
import {
	extractMcpToolCallName,
	isJsonRpcNotification,
} from "./mcp-request-inspection";
import { withNativeCatalogTools } from "./mcp/native-catalog-tools";
import type { McpAccessDenialReason } from "./mcp/security-decision";
import { mcpPlatformHosts } from "./platform-hosts";
import type { ResolvedApp } from "./resolution-types";

/**
 * Request-level MCP access gate (`enforceMcpAccess`): authentication,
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
	return enforceMcpAccessScopes({
		request,
		hostname,
		resolvedApp,
		tools,
		env,
		multiOrgSelection,
		isDev,
	});
}
