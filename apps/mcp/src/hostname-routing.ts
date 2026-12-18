import { setD1LedgerOrganization } from "@tedix/db/slow-query";
import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import { readBoundedRequestBody } from "@tedix/mcp-shared/transport-protocol";
import type { PersonalAgentVisitor } from "@tedix/api-contract/schemas/personal-agent-session";
import {
	checkSignedOutPersonalAgentSession,
	poppyAccessError,
} from "./personal-agent-session";
import { handlePersonalAgentInterfaces } from "./personal-agent-interfaces";
import { handlePersonalAgentConversations } from "./personal-agent-conversations";
import {
	apiWorkspaceLookup,
	resolveWorkspaceRouteAccess,
} from "./workspace-route-access";
import { shouldBindHumanToTedi } from "./connect-organization";
import { mcpPlatformHosts } from "./platform-hosts";
import { getApiClient } from "./lib/api-client";
import { contentFreeMcpException, createMcpLogger } from "./log";
import {
	startPoppyDoorRequest,
	type PoppyDoorTraffic,
} from "./poppy-door-traffic";
import {
	recordMcpAccessDenial,
	recordProtocolDenialIfPresent,
} from "./mcp/security-decision";
import {
	checkMcpRequestRateLimit,
	mcpRateLimitResponse,
} from "./middleware/rate-limit";
import { handlePreviewRequest } from "./preview";
import {
	resolveAppBySlug,
	resolveAppFromHostname,
	type ResolvedApp,
} from "./resolution";
import {
	isRetryableUpstreamError,
	unexpectedGatewayErrorResponse,
	upstreamUnavailableResponse,
} from "./upstream";
import { maybeHandleSubscriptionsListen } from "./mcp-events-routes";
import { validateMcpOrigin } from "./mcp-origin";
import { maybeHandleBootstrapFastMcp } from "./codemode-fast-paths";
import { enforceMcpAccess } from "./mcp-access";
import { handleMcpRequest } from "./mcp-request";
import { resolvePrimaryTedi } from "./mcp-request-tedis";
import { requestPhaseTimings } from "./mcp/phase-timings";
import { requestBodyTooLargeResponse } from "./json-rpc-envelope";
import { honoApp } from "./public-routes";
import type { RequestAuthState } from "./request-auth-stage";

const log = createMcpLogger("mcp.router");

export async function routeByHostname({
	auth,
	url,
	hostname,
	clientIp,
	isDev,
	env,
	ctx,
	phaseTimings,
	traffic,
}: {
	auth: RequestAuthState;
	url: URL;
	hostname: string;
	clientIp: string;
	isDev: boolean;
	env: CloudflareEnv;
	ctx: ExecutionContext;
	phaseTimings: ReturnType<typeof requestPhaseTimings>;
	traffic: { door?: PoppyDoorTraffic };
}): Promise<Response> {
	let { request } = auth;
	const {
		hostnameInfo,
		oauthJwtPayload,
		multiOrgSelection,
		isMcpPath,
		mcpEndpoint,
		poppyInterface,
		hasPoppyAccessToken,
		hasAnyAuth,
		logAuthAccessTiming,
	} = auth;

	// Step 3: Hostname-based routing
	if (isDev) {
		console.log(
			`[MCP Router] Hostname: ${hostname}, Type: ${hostnameInfo.type}, AppSlug: ${hostnameInfo.appSlug ?? "none"}`,
		);
	}

	// Both subdomain and custom domain routes share identical auth enforcement:
	// 1. authMode check (~line 411) — requires auth if mcpConfig.authMode === "authenticated"
	// 2. toolScopes / enforcePolicies (~line 442) — per-tool scope checking
	// 3. Rate limiting (~line 507)
	// Custom domains only differ in resolution path (two API calls vs one).
	if (hostnameInfo.type === "subdomain" || hostnameInfo.type === "custom") {
		if (isDev && request.method === "GET" && url.pathname === "/mcp") {
			const accept = request.headers.get("accept") ?? "none";
			console.log(`[MCP Router] GET /mcp headers: accept=${accept}`);
		}
		let resolvedApp: ResolvedApp | null;
		try {
			resolvedApp =
				auth.earlyResolvedApp ??
				(await resolveAppFromHostname(hostnameInfo, env, ctx));
			auth.earlyResolvedApp = null; // allow GC
		} catch (error) {
			// Transient apps/api unavailability (warming 5xx / dropped service
			// binding) → 503 + Retry-After so clients retry, not a bare 502.
			if (isRetryableUpstreamError(error)) {
				log.warn("App resolution upstream unavailable", {
					event: "resolution.route_upstream_unavailable",
					outcome: "unavailable",
					error: contentFreeMcpException(error),
				});
				return upstreamUnavailableResponse();
			}
			log.error("App resolution failed", {
				event: "resolution.route_lookup_failed",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
			return new Response(
				JSON.stringify({
					error: "Upstream error",
					message: "Failed to resolve app.",
				}),
				{ status: 502, headers: { "Content-Type": "application/json" } },
			);
		}
		if (isDev) {
			console.log(
				`[MCP Router] Subdomain routing - App resolved: ${resolvedApp?.app?.slug ?? "NOT FOUND"}`,
			);
		}

		if (!resolvedApp) {
			return new Response(
				JSON.stringify({
					error: "App not found",
					message:
						hostnameInfo.type === "subdomain"
							? `No app found for subdomain: ${hostnameInfo.appSlug}`
							: `No app found for domain: ${hostnameInfo.customDomain}`,
				}),
				{
					status: 404,
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		const { app } = resolvedApp;
		if (app.organizationId) setD1LedgerOrganization(app.organizationId);
		if (
			hasPoppyAccessToken &&
			(!app.organizationId || app.metadata?.mcpConfig?.authMode !== "public")
		)
			return poppyAccessError("invalid_token");
		if (
			(mcpEndpoint || poppyInterface) &&
			!hasAnyAuth &&
			app.organizationId &&
			app.metadata?.mcpConfig?.authMode === "public"
		) {
			traffic.door = startPoppyDoorRequest({ request, resolvedApp, env });
		}

		if (app.visibility === "disabled") {
			await recordMcpAccessDenial({
				request,
				resolvedApp,
				env,
				ctx,
				reason: "app_disabled",
				httpStatus: 404,
			});
			return new Response(
				JSON.stringify({
					error: "App disabled",
					message: "This MCP app is disabled.",
				}),
				{ status: 404, headers: { "Content-Type": "application/json" } },
			);
		}

		// Rate limit
		const rateLimit = await checkMcpRequestRateLimit(
			env,
			app.id,
			request.headers,
			clientIp,
		);
		if (!rateLimit.allowed) {
			await recordMcpAccessDenial({
				request,
				resolvedApp,
				env,
				ctx,
				reason: "rate_limited",
				httpStatus: 429,
			});
			return mcpRateLimitResponse(rateLimit);
		}
		requestPhaseTimings(ctx).mark("rate_limit_done");

		// authz: API verifies the Poppy Session and any issuer scope before dispatch.
		if (poppyInterface) {
			if (!app.organizationId || app.metadata?.mcpConfig?.authMode !== "public")
				return new Response(null, { status: 404 });
			const handler = url.pathname.startsWith("/mcp/poppy/conversations")
				? handlePersonalAgentConversations
				: handlePersonalAgentInterfaces;
			return handler({
				request,
				appId: app.id,
				organizationId: app.organizationId,
				env,
				onVerifiedClientId: (clientId) => traffic.door?.identify(clientId),
			});
		}

		let personalAgentSession: PersonalAgentVisitor | undefined;
		if (
			isMcpPath &&
			!hasAnyAuth &&
			app.organizationId &&
			app.metadata?.mcpConfig?.authMode === "public"
		) {
			const sessionError = await checkSignedOutPersonalAgentSession({
				onVerified: (identity) => {
					personalAgentSession = identity;
				},
				onVerifiedClientId: (clientId) => traffic.door?.identify(clientId),
				request,
				appId: app.id,
				organizationId: app.organizationId,
				env,
			});
			if (sessionError) return sessionError;
			if (hasPoppyAccessToken) {
				const headers = new Headers(request.headers);
				headers.delete("Authorization");
				headers.delete("Poppy-Session");
				request = new Request(request, { headers, signal: request.signal });
			}
		}

		if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
			const accessError = await phaseTimings.measure("policy", () =>
				enforceMcpAccess({
					request,
					hostname,
					resolvedApp,
					env,
					oauthJwtPayload,
					multiOrgSelection,
					isDev,
				}),
			);
			if (accessError) {
				if (accessError.reason)
					await recordMcpAccessDenial({
						request,
						resolvedApp,
						env,
						ctx,
						reason: accessError.reason,
						httpStatus: accessError.response.status,
					});
				return accessError.response;
			}
			requestPhaseTimings(ctx).mark("access_done");
		}

		// Resolve tediId for human callers (no tediId in JWT, org known from app).
		//
		// By default a human OAuth caller is promoted to their org's primary (or
		// fallback org-scoped) tedi, so they act as that worker (delegationMode
		// "human_to_tedi", demoted to subjectUserId). Set mcpConfig.bindHumanToTedi
		// = false to keep the human as the principal instead: actorType stays
		// "user", scopes come from their own OAuth/FGA grant, and audit attributes
		// to the human — the conventional MCP-OAuth model. This only affects human
		// OAuth callers; autonomous tedi M2M callers already carry
		// x-tedix-auth-tedi-id and never enter this block.
		const appMcpConfig = app.metadata?.mcpConfig as
			| Record<string, unknown>
			| undefined;
		const bindHumanToTedi = shouldBindHumanToTedi(
			appMcpConfig,
			multiOrgSelection,
			{
				// Set only from validateAuth's service-binding result; the
				// inbound x-tedix-auth-* namespace is stripped above.
				kernel:
					request.headers.get("x-tedix-auth-type") === "service" &&
					request.headers.get("x-tedix-auth-kernel") === "true",
			},
		);
		if (
			bindHumanToTedi &&
			!request.headers.get("x-tedix-auth-tedi-id") &&
			request.headers.get("x-tedix-auth-user-id") &&
			app.organizationId
		) {
			const userId = request.headers.get("x-tedix-auth-user-id")!;
			const resolvedTediId = await resolvePrimaryTedi(
				env,
				userId,
				app.organizationId,
			);
			if (resolvedTediId) {
				const headers = new Headers(request.headers);
				headers.set("x-tedix-auth-tedi-id", resolvedTediId);
				request = new Request(request, { headers, signal: request.signal });
				log.info("Resolved user to tedi", {
					event: "router.user_tedi_resolved",
					userId,
					organizationId: app.organizationId,
					tediId: resolvedTediId,
				});
			} else {
				log.warn("Failed to resolve tedi for user", {
					event: "router.user_tedi_unresolved",
					userId,
					organizationId: app.organizationId,
				});
			}
		} else if (
			!bindHumanToTedi &&
			!request.headers.get("x-tedix-auth-tedi-id") &&
			request.headers.get("x-tedix-auth-user-id")
		) {
			log.info("Human principal acts as themselves (bindHumanToTedi=false)", {
				event: "router.human_principal",
				userId: request.headers.get("x-tedix-auth-user-id")!,
				organizationId: app.organizationId,
				appSlug: app.slug,
			});
			logAuthAccessTiming();
		}

		// Headless widget preview runs a tool as the app with query-string
		// arguments and none of the MCP access checks (sign-in, tool scopes,
		// gateway guard, approvals). Serve it only in local development.
		if (url.pathname === "/_preview") {
			if (!isDev) return new Response(null, { status: 404 });
			return handlePreviewRequest(request, url, app, env);
		}

		// Streamable HTTP security: validate browser Origin on MCP endpoint requests.
		if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
			const originError = validateMcpOrigin(request, env, resolvedApp);
			if (originError) {
				await recordMcpAccessDenial({
					request,
					resolvedApp,
					env,
					ctx,
					reason: originError.reason,
					httpStatus: originError.response.status,
				});
				return originError.response;
			}
		}

		// A workspace's own agent: forward the JSON-RPC body into the object
		// that owns the workspace. The caller passed every gate above (auth,
		// access, rate limit, origin); the object scopes the call to the app's
		// organization and records the principal on every change record.
		const workspaceMatch = url.pathname.match(/^\/mcp\/workspaces\/([^/]+)$/);
		let routedWorkspaceId: string | null = null;
		if (workspaceMatch) {
			try {
				routedWorkspaceId = decodeURIComponent(workspaceMatch[1] ?? "");
			} catch {
				routedWorkspaceId = null;
			}
		}
		if (
			routedWorkspaceId === null &&
			(url.pathname === "/mcp/workspaces" ||
				url.pathname.startsWith("/mcp/workspaces/"))
		)
			return Response.json(
				{ error: "workspace_route_not_found" },
				{ status: 404 },
			);
		const workspaceRuntime = (env as { WORKSPACE_RUNTIME?: Fetcher })
			.WORKSPACE_RUNTIME;
		if (workspaceMatch && routedWorkspaceId !== null) {
			if (request.method !== "POST") {
				return new Response("Method not allowed", { status: 405 });
			}
			if (!app.organizationId || !workspaceRuntime)
				return Response.json(
					{ error: "workspace_runtime_unavailable" },
					{ status: 503 },
				);
			const tediId = request.headers.get("x-tedix-auth-tedi-id");
			const userId = request.headers.get("x-tedix-auth-user-id");
			const workspaceId = routedWorkspaceId;
			const access = await resolveWorkspaceRouteAccess(
				apiWorkspaceLookup(env, workspaceId),
				{
					organizationId: app.organizationId,
					workspaceId,
					authType: request.headers.get("x-tedix-auth-type"),
					tediId,
					userId,
					bearerToken:
						request.headers
							.get("Authorization")
							?.match(/^Bearer\s+(.+)$/i)?.[1] ?? null,
					scopes: (request.headers.get("x-tedix-auth-scopes") ?? "")
						.split(/\s+/)
						.filter(Boolean),
				},
			);
			if (access === "unauthenticated")
				return Response.json(
					{ error: "invalid_token" },
					{
						status: 401,
						headers: {
							"WWW-Authenticate": buildWwwAuthenticate(
								hostname,
								"invalid_token",
							),
						},
					},
				);
			if (access !== "allow")
				return Response.json(
					access === "deny"
						? { error: "workspace_not_found" }
						: { error: "workspace_access_unavailable" },
					{ status: access === "deny" ? 404 : 503 },
				);
			const isTedi = request.headers.get("x-tedix-auth-type") === "tedi";
			const isPerson = ["oauth", "user"].includes(
				request.headers.get("x-tedix-auth-type") ?? "",
			);
			const headers = new Headers({
				"content-type": "application/json",
				"X-Workspace-Org": app.organizationId,
				"X-Workspace-Id": workspaceId,
				"X-Workspace-Actor-Id":
					(isTedi ? tediId : isPerson ? userId : null) ?? `app:${app.id}`,
				"X-Workspace-Actor-Kind": isTedi
					? "tedi"
					: isPerson && userId
						? "user"
						: "external_agent",
				"X-Workspace-Scopes": request.headers.get("x-tedix-auth-scopes") ?? "",
			});
			const body = await readBoundedRequestBody(request);
			if (body.tooLarge) return requestBodyTooLargeResponse();
			return workspaceRuntime.fetch(
				new Request("https://workspace.internal/mcp", {
					method: "POST",
					headers,
					body: body.text,
					signal: request.signal,
				}),
			);
		}

		// Route to MCP
		if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
			if (isDev) {
				console.log(
					`[MCP Router] >>> Stateless MCP for app: ${app.slug} (${app.id})`,
				);
			}

			const subscriptionResponse = await maybeHandleSubscriptionsListen(
				request,
				resolvedApp,
				env,
			);
			if (subscriptionResponse) return subscriptionResponse;

			try {
				const bootstrapFastResponse = await maybeHandleBootstrapFastMcp(
					request,
					resolvedApp,
				);
				if (bootstrapFastResponse) {
					return recordProtocolDenialIfPresent({
						request,
						response: bootstrapFastResponse,
						resolvedApp,
						env,
						ctx,
					});
				}
				return recordProtocolDenialIfPresent({
					request,
					response: await handleMcpRequest(
						request,
						resolvedApp,
						env,
						ctx,
						multiOrgSelection,
						undefined,
						undefined,
						personalAgentSession,
					),
					resolvedApp,
					env,
					ctx,
				});
			} catch (error) {
				// handleMcpRequest → getAppContext / aggregate can throw on a
				// transient apps/api drop; without this guard it escapes as an
				// uncaught Worker 500. Map transient → 503 + Retry-After.
				if (isRetryableUpstreamError(error)) {
					log.warn("MCP request upstream unavailable", {
						event: "router.request_upstream_unavailable",
						outcome: "unavailable",
						error: contentFreeMcpException(error),
					});
					return upstreamUnavailableResponse();
				}
				throw error;
			}
		}

		return honoApp.fetch(request, env, ctx);
	}

	// Step 4: Base domain handling
	if (hostnameInfo.type === "base_domain") {
		const isMcpRoute =
			url.pathname === "/mcp" || url.pathname.startsWith("/mcp/");

		if (!isMcpRoute) {
			return honoApp.fetch(request, env, ctx);
		}

		let domainApp: Awaited<
			ReturnType<ReturnType<typeof getApiClient>["apps"]["getByDomain"]>
		>["app"] = null;
		try {
			const client = getApiClient({
				serviceFetch: env.API_SERVICE,
			});
			domainApp = (
				await client.apps.getByDomain({
					domain: hostname,
				})
			).app;
		} catch (error) {
			log.error("Custom domain lookup failed", {
				event: "router.custom_domain_lookup_failed",
				serverHost: hostname,
				outcome: "unavailable",
				error,
			});
			// A transient apps/api drop here would otherwise silently fall through
			// to the dev fallback; surface it honestly as 503 + Retry-After.
			if (isRetryableUpstreamError(error)) {
				return upstreamUnavailableResponse();
			}
		}

		if (domainApp) {
			if (isDev) {
				console.log(
					`[MCP Router] Base domain ${hostname} is registered as customMcpDomain for app: ${domainApp.slug}`,
				);
			}

			let resolvedApp: ResolvedApp | null;
			try {
				resolvedApp = await resolveAppBySlug(domainApp.slug, env, ctx);
			} catch (error) {
				log.error("Custom domain app metadata load failed", {
					event: "router.custom_domain_metadata_failed",
					serverHost: hostname,
					appSlug: domainApp.slug,
					outcome: "unavailable",
					error,
				});
				if (isRetryableUpstreamError(error)) {
					return upstreamUnavailableResponse();
				}
				return new Response(
					JSON.stringify({
						error: "Upstream error",
						message: "Failed to resolve custom MCP domain app metadata.",
					}),
					{ status: 502, headers: { "Content-Type": "application/json" } },
				);
			}
			if (!resolvedApp || resolvedApp.app.id !== domainApp.id) {
				log.error("Custom domain app metadata missing", {
					event: "router.custom_domain_metadata_missing",
					serverHost: hostname,
					appSlug: domainApp.slug,
					outcome: "misconfigured",
				});
				return new Response(
					JSON.stringify({
						error: "Upstream error",
						message: "Failed to resolve custom MCP domain app metadata.",
					}),
					{ status: 502, headers: { "Content-Type": "application/json" } },
				);
			}
			const rateLimit = await checkMcpRequestRateLimit(
				env,
				resolvedApp.app.id,
				request.headers,
				clientIp,
			);
			if (!rateLimit.allowed) {
				await recordMcpAccessDenial({
					request,
					resolvedApp,
					env,
					ctx,
					reason: "rate_limited",
					httpStatus: 429,
				});
				return mcpRateLimitResponse(rateLimit);
			}

			const accessError = await phaseTimings.measure("policy", () =>
				enforceMcpAccess({
					request,
					hostname,
					resolvedApp,
					env,
					oauthJwtPayload,
					multiOrgSelection,
					isDev,
				}),
			);
			if (accessError) {
				if (accessError.reason)
					await recordMcpAccessDenial({
						request,
						resolvedApp,
						env,
						ctx,
						reason: accessError.reason,
						httpStatus: accessError.response.status,
					});
				return accessError.response;
			}

			const originError = validateMcpOrigin(request, env, resolvedApp);
			if (originError) {
				await recordMcpAccessDenial({
					request,
					resolvedApp,
					env,
					ctx,
					reason: originError.reason,
					httpStatus: originError.response.status,
				});
				return originError.response;
			}
			let response: Response;
			try {
				response = await handleMcpRequest(
					request,
					resolvedApp,
					env,
					ctx,
					multiOrgSelection,
				);
			} catch (error) {
				const retryable = isRetryableUpstreamError(error);
				const fields = {
					event: "router.custom_domain_request_failed",
					serverHost: hostname,
					outcome: "unavailable",
					error: contentFreeMcpException(error),
				} as const;
				if (retryable) log.warn("MCP request upstream unavailable", fields);
				else log.error("MCP request failed", fields);
				return retryable
					? upstreamUnavailableResponse()
					: unexpectedGatewayErrorResponse();
			}
			return recordProtocolDenialIfPresent({
				request,
				response,
				resolvedApp,
				env,
				ctx,
			});
		}

		// Local dev fallback
		const defaultAppSlug = env.DEFAULT_APP_SLUG;

		if (defaultAppSlug) {
			if (isDev) {
				console.log(
					`[MCP Router] Base domain with DEFAULT_APP_SLUG fallback: ${defaultAppSlug}`,
				);
			}

			try {
				const result = await resolveAppBySlug(defaultAppSlug, env, ctx);

				if (result) {
					if (isDev) {
						console.log(
							`[MCP Router] >>> Stateless MCP for default app: ${result.app.slug} (${result.app.id})`,
						);
					}

					const resolvedApp: ResolvedApp = {
						app: {
							id: result.app.id,
							slug: result.app.slug,
							name: result.app.name,
							domain: result.app.domain,
							organizationId: result.app.organizationId,
							visibility: result.app.visibility,
						},
						metadata: result.metadata,
						tools: result.tools ?? [],
					};

					const rateLimit = await checkMcpRequestRateLimit(
						env,
						result.app.id,
						request.headers,
						clientIp,
					);
					if (!rateLimit.allowed) {
						await recordMcpAccessDenial({
							request,
							resolvedApp,
							env,
							ctx,
							reason: "rate_limited",
							httpStatus: 429,
						});
						return mcpRateLimitResponse(rateLimit);
					}

					const accessError = await phaseTimings.measure("policy", () =>
						enforceMcpAccess({
							request,
							hostname,
							resolvedApp,
							env,
							oauthJwtPayload,
							multiOrgSelection,
							isDev,
						}),
					);
					if (accessError) {
						if (accessError.reason)
							await recordMcpAccessDenial({
								request,
								resolvedApp,
								env,
								ctx,
								reason: accessError.reason,
								httpStatus: accessError.response.status,
							});
						return accessError.response;
					}

					const originError = validateMcpOrigin(request, env, resolvedApp);
					if (originError) {
						await recordMcpAccessDenial({
							request,
							resolvedApp,
							env,
							ctx,
							reason: originError.reason,
							httpStatus: originError.response.status,
						});
						return originError.response;
					}
					return recordProtocolDenialIfPresent({
						request,
						response: await handleMcpRequest(
							request,
							resolvedApp,
							env,
							ctx,
							multiOrgSelection,
						),
						resolvedApp,
						env,
						ctx,
					});
				}
			} catch (error) {
				log.error("Default app lookup failed", {
					event: "router.default_app_lookup_failed",
					appSlug: defaultAppSlug,
					outcome: "unavailable",
					error,
				});
				if (isRetryableUpstreamError(error)) {
					return upstreamUnavailableResponse();
				}
			}
			if (isDev) {
				console.log(
					`[MCP Router] DEFAULT_APP_SLUG '${defaultAppSlug}' not found in database`,
				);
			}
		}

		if (isDev) {
			console.log(
				`[MCP Router] Base domain access rejected - subdomain required`,
			);
		}

		if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
			return new Response(
				JSON.stringify({
					error: "App subdomain required",
					message: `All MCP access requires an app subdomain. Use {app}.${mcpPlatformHosts(env).mcpHostSuffix} format.`,
					example: `tedix.${mcpPlatformHosts(env).mcpHostSuffix}/mcp`,
					hint: "For local development, set DEFAULT_APP_SLUG=tedix in wrangler.jsonc vars or use X-Tedix-Host header",
				}),
				{
					status: 400,
					headers: { "Content-Type": "application/json" },
				},
			);
		}
	}

	// Step 5: All other requests
	return honoApp.fetch(request, env, ctx);
}
