import { setD1LedgerOrganization } from "@tedix/db/d1-ledger";
import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import { readBoundedRequestBody } from "@tedix/mcp-shared/transport-body";
import type { PersonalAgentVisitor } from "@tedix/api-contract/schemas/personal-agent-session";
import { poppyAccessError } from "./personal-agent-session";
import {
	apiWorkspaceLookup,
	resolveWorkspaceRouteAccess,
} from "./workspace-route-access";
import { contentFreeMcpException, createMcpLogger } from "./log";
import {
	recordMcpAccessDenial,
	recordProtocolDenialIfPresent,
} from "./mcp/security-decision";
import { handlePreviewRequest } from "./preview";
import { resolveAppFromHostname } from "./resolution";
import type { ResolvedApp } from "./resolution-types";
import {
	isRetryableUpstreamError,
	upstreamUnavailableResponse,
} from "./upstream";
import { startPoppyDoorRequest } from "./poppy-door-traffic";
import type { HostnameRouteInput } from "./hostname-route-input";
import { enforceHostnameRateLimit } from "./hostname-rate-limit";
import { bindHumanToAppTedi } from "./human-tedi-binding";
import {
	dispatchPoppyInterface,
	verifyPoppyHostnameSession,
} from "./poppy-hostname-routing";
import { maybeHandleSubscriptionsListen } from "./mcp-subscription-listen-route";
import { validateMcpOrigin } from "./mcp-origin";
import { maybeHandleBootstrapFastMcp } from "./mcp-bootstrap-fast-path";
import { enforceMcpAccess } from "./mcp-access";
import { handleMcpRequest } from "./mcp-request";
import { requestPhaseTimings } from "./mcp/phase-timings";
import { requestBodyTooLargeResponse } from "./json-rpc-envelope";
import { honoApp } from "./public-routes";

const log = createMcpLogger("mcp.router");

export async function routeAppHostname({
	auth,
	url,
	hostname,
	clientIp,
	isDev,
	env,
	ctx,
	phaseTimings,
	traffic,
}: HostnameRouteInput): Promise<Response> {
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

	const rateLimitError = await enforceHostnameRateLimit({
		request,
		resolvedApp,
		env,
		ctx,
		clientIp,
	});
	if (rateLimitError) return rateLimitError;
	requestPhaseTimings(ctx).mark("rate_limit_done");

	// authz: API verifies the Poppy Session and any issuer scope before dispatch.
	if (poppyInterface) {
		if (!app.organizationId || app.metadata?.mcpConfig?.authMode !== "public")
			return new Response(null, { status: 404 });
		return dispatchPoppyInterface({
			request,
			url,
			appId: app.id,
			organizationId: app.organizationId,
			env,
			traffic,
		});
	}

	let personalAgentSession: PersonalAgentVisitor | undefined;
	if (
		isMcpPath &&
		!hasAnyAuth &&
		app.organizationId &&
		app.metadata?.mcpConfig?.authMode === "public"
	) {
		const session = await verifyPoppyHostnameSession({
			request,
			appId: app.id,
			organizationId: app.organizationId,
			env,
			traffic,
			hasPoppyAccessToken,
		});
		if (session instanceof Response) return session;
		({ request, personalAgentSession } = session);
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

	request = await bindHumanToAppTedi({
		request,
		app,
		env,
		multiOrgSelection,
		logAuthAccessTiming,
	});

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
						"WWW-Authenticate": buildWwwAuthenticate(hostname, "invalid_token"),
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
