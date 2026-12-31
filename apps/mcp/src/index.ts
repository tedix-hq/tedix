/**
 * Tedix MCP Worker
 * Customer-facing stateless MCP server for Apps SDK integration
 *
 * Architecture: Stateless per-request McpServer built from cached D1 data.
 * Durable Objects retain subscriptions and daily counters, never MCP servers.
 * A new McpServer + transport is created per request via mountMcp() from
 * @tedix/mcp-shared/transport (server.connect() to a single-exchange
 * stateless transport).
 *
 * Routing Strategy (Hostname-Based Multi-Tenancy):
 *
 * all apps use subdomain routing - no special "aggregator" mode.
 * Tedix is equal to all other apps (tedix.mcp.tedix.dev).
 *
 * 1. Subdomain (App-scoped):
 *    - tedix.mcp.tedix.dev → Stateless MCP (app: tedix)
 *    - acme.mcp.tedix.dev → Stateless MCP (app: acme)
 *    - mobile-de.mcp.tedix.tech → Stateless MCP (app: mobile-de, local dev)
 *
 * 2. Custom Domain (App-scoped):
 *    - mcp.acme.example → Stateless MCP (lookup by custom domain)
 *
 * 3. Base Domain (Error):
 *    - mcp.tedix.dev (no subdomain) → Error, must use subdomain
 *    - localhost:3000 → Use X-Tedix-Host header to simulate subdomain
 *
 * .well-known Endpoints:
 * - /.well-known/openai-apps-challenge → App's challenge token from D1
 * - /.well-known/oauth-protected-resource → OAuth metadata JSON
 *
 * The fetch handler dispatches to internal-routes.ts, public-routes.ts,
 * request-auth-stage.ts and hostname-routing.ts. Aggregation and its caches
 * live in aggregate-surface.ts.
 *
 * Design rationale behind the caching, aggregation and trust-header behaviour
 * in this file: `docs/engineering/mcp/runtime.md`. Scoped operating
 * rules: `apps/mcp/AGENTS.md`.
 */
import { withD1Ledger } from "@tedix/db/d1-ledger";
import type { WalletRpc } from "@tedix/api-contract/schemas/billing-wallet";
import type { SavedResultCounts } from "@tedix/api-contract/schemas/saved-result-counts";
import {
	PRE_TOOL_DEADLINE_MS,
	requestPhaseTimings,
	withPreToolDeadline,
} from "./mcp/phase-timings";
import { extractMcpToolCallName } from "./mcp-request-inspection";
import {
	requestTraceId,
	traceIdFromHeaders,
	correlatedErrorResponse,
} from "@tedix/worker-kit/request-correlation";
import {
	isServiceBinding,
	stripServiceBindingMarker,
} from "@tedix/worker-kit/request-auth";
import { takeUnmatchedRoute } from "@tedix/worker-kit/errors";
import { WorkerEntrypoint } from "cloudflare:workers";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { readBoundedRequestBody } from "@tedix/mcp-shared/transport-body";
import { walletStub } from "./billing-wallet";
import { formatGatewayAuthResponse } from "./gateway-auth-error";
import { wakeGatewayChecks } from "./gateway-checks-wake";
import { stripRedundantApiKeyHeader } from "./auth-token";
import { resolveRequestHostname } from "./hostname";
import {
	contentFreeMcpException,
	createMcpLogger,
	mcpFailureClass,
	mcpRouteLabel,
	mcpThrowSite,
} from "./log";
import { safeOperationId } from "./mcp/security-decision";
import { scrubSensitiveLogText } from "./mcp/handler-log-redaction";
import {
	handleExternalAgentCredentialAudience,
	handleExternalAgentSessionExchange,
} from "./external-agent-session";
import { type PoppyDoorTraffic } from "./poppy-door-traffic";
import {
	preToolDeadlineResponse,
	unexpectedGatewayErrorResponse,
} from "./upstream";
import { handleInternalSubscriptionPublish } from "./mcp-subscription-publish-route";
import { deferRefreshUntilResponse } from "./foreground-response";
import { routeByHostname } from "./hostname-routing";
import { handleInternalRoutes } from "./internal-routes";
import { handlePublicProbe, handlePublicRoutes } from "./public-routes";
import {
	authenticateRequest,
	stripUntrustedRequestHeaders,
} from "./request-auth-stage";

const log = createMcpLogger("mcp.router");

export { McpSubscriptionDurableObject } from "./subscription-durable-object";
export { DiscoveryShardRebuildEntrypoint } from "./discovery-shard-rebuild";
// =============================================================================
// WORKFLOW exports
// =============================================================================

// Generic server-side MCP Tasks executor — backs config-driven `_asyncTask`
// tools that opt into the io.modelcontextprotocol/tasks extension.
export { GenericTasksWorkflow } from "./workflows/generic-tasks-workflow";

// =============================================================================
// main fetch handler
// =============================================================================

const worker = {
	async fetch(
		request: Request,
		env: CloudflareEnv,
		ctx: ExecutionContext,
		traffic: { door?: PoppyDoorTraffic },
		requestStartedAt: number,
	): Promise<Response> {
		const phaseTimings = requestPhaseTimings(ctx, requestStartedAt);
		phaseTimings.mark("worker_setup_done");
		const authPhaseStartedAt = performance.now();
		const url = new URL(request.url);
		if (url.pathname !== "/external-agents/session")
			request = stripRedundantApiKeyHeader(request);

		let hostname = resolveRequestHostname(request.headers, url, env);
		const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
		const isDev = env.ENVIRONMENT === "development";
		if (
			isDev &&
			(hostname === "host.docker.internal" ||
				hostname === "localhost" ||
				hostname === "127.0.0.1")
		) {
			const localAppSlug = url.searchParams.get("appSlug");
			if (localAppSlug && /^[a-z0-9-]+$/i.test(localAppSlug)) {
				hostname = `${localAppSlug}.mcp.tedix.tech`;
			}
		}

		// Preserve the local routing override in the dev-only diagnostics.
		const debugTedixHost =
			isDev && url.pathname === "/debug/hostname"
				? (request.headers.get("x-tedix-host") ?? undefined)
				: undefined;
		request = stripUntrustedRequestHeaders(request);

		const probe = handlePublicProbe(
			request,
			url,
			env,
			ctx,
			isDev,
			debugTedixHost,
		);
		if (probe) return probe;

		if (url.pathname === "/external-agents/session") {
			return handleExternalAgentSessionExchange(request, env);
		}
		if (url.pathname === "/external-agents/credential") {
			return handleExternalAgentCredentialAudience(request, env);
		}

		const internalResponse = await handleInternalRoutes(request, url, env, ctx);
		if (internalResponse) return internalResponse;

		const publicResponse = await handlePublicRoutes(
			request,
			url,
			hostname,
			env,
			ctx,
		);
		if (publicResponse) return publicResponse;

		let toolCallName: string | undefined;
		if (url.pathname === "/mcp") {
			phaseTimings.mark("body_read_start");
			toolCallName = await extractMcpToolCallName(request);
			phaseTimings.mark("body_read_done");
		}
		const serve = () =>
			deferRefreshUntilResponse(ctx, async () => {
				const auth = await authenticateRequest(
					request,
					url,
					hostname,
					env,
					ctx,
					phaseTimings,
					authPhaseStartedAt,
					toolCallName !== undefined && toolCallName !== "code",
				);
				if (auth instanceof Response) return auth;
				phaseTimings.mark("auth_done");

				return routeByHostname({
					auth,
					url,
					hostname,
					clientIp,
					isDev,
					env,
					ctx,
					phaseTimings,
					traffic,
				});
			});
		if (toolCallName !== undefined)
			return withPreToolDeadline(ctx, serve, (report) => {
				log.warn("Tool call refused before its tool started", {
					event: "tool_call.pre_tool_deadline",
					outcome: "unavailable",
					deadlineMs: PRE_TOOL_DEADLINE_MS,
					...report,
				});
				return preToolDeadlineResponse();
			});
		return serve();
	},
};

/**
 * Service-binding ingress. Internal callers bind with
 * `"entrypoint": "InternalEntrypoint"`; the internet reaches only the default
 * export, which strips the `X-Service-Binding` marker, so binding trust is
 * unreachable from a public request.
 */
export class InternalEntrypoint extends WorkerEntrypoint<CloudflareEnv> {
	override async fetch(request: Request): Promise<Response> {
		return fetchWithCorrelation(request, this.env, this.ctx);
	}

	/** Organization wallet calls from other Tedix Workers (model-call holds). */
	async wallet(
		organizationId: string,
		route: Parameters<WalletRpc["wallet"]>[1],
		body: unknown,
	): Promise<unknown> {
		const response = await walletStub(this.env, organizationId).fetch(
			`https://wallet.internal/wallet/${route}`,
			{ method: "POST", body: JSON.stringify(body) },
		);
		if (!response.ok) throw new Error(`Wallet status ${response.status}`);
		return response.json();
	}

	/** Saved Code Mode results that hold a billing answer: counts, no text. */
	async countSavedResults(cursor?: string): Promise<SavedResultCounts> {
		const { countSavedResults } =
			await import("./mcp/codemode-result-billing-reads");
		return countSavedResults(this.env.AGGREGATE_CACHE, cursor);
	}
}

/** Bound time spent enriching error logs independently of the response. */
const FAILURE_LOG_BODY_BUDGET_MS = 100;

async function readFailureReason(response: Response): Promise<string> {
	try {
		if (
			!(response.headers.get("Content-Type") ?? "")
				.toLowerCase()
				.includes("json")
		)
			return "unspecified";
		const body = await readBoundedRequestBody(response.clone());
		const envelope: unknown = body.tooLarge ? null : JSON.parse(body.text);
		return (
			(isRecord(envelope) ? logOperationId(envelope.error) : undefined) ??
			"unspecified"
		);
	} catch {
		return "unspecified";
	}
}

function logOperationId(value: unknown): string | undefined {
	const id = safeOperationId(value);
	return id === undefined ? undefined : scrubSensitiveLogText(id);
}

async function readMcpFailureFields(request: Request) {
	try {
		const body = await readBoundedRequestBody(request);
		const envelope: unknown = body.tooLarge ? null : JSON.parse(body.text);
		if (!isRecord(envelope)) return;
		const mcpMethod = logOperationId(envelope.method);
		const toolName =
			mcpMethod === "tools/call" && isRecord(envelope.params)
				? logOperationId(envelope.params.name)
				: undefined;
		return { mcpMethod, toolName };
	} catch {
		return;
	} finally {
		// Cancelling a teed branch can wait for its sibling to finish.
		void request.body?.cancel().catch(() => {});
	}
}

async function fetchWithCorrelation(
	request: Request,
	env: CloudflareEnv,
	ctx: ExecutionContext,
): Promise<Response> {
	const requestStartedAt = performance.now();
	const traceId = requestTraceId(request.headers);
	const traffic: { door?: PoppyDoorTraffic } = {};
	const method = request.method;
	const path = new URL(request.url).pathname;
	// Let a cold checker start while this gateway opens its core store.
	if (path === "/mcp") wakeGatewayChecks(request, env, ctx);
	const routeLabel = mcpRouteLabel(path);
	const route = `${method} ${path}`;
	// Routing can consume the body. Keep a copy to inspect only on failure.
	const mcpRequest =
		method === "POST" &&
		(path === "/mcp" || path.startsWith("/mcp/")) &&
		request.body &&
		(request.headers.get("Content-Type") ?? "")
			.toLowerCase()
			.includes("application/json")
			? request.clone()
			: undefined;
	// The MCP handler owns SEP-414 body metadata; don't override it with a generated header.
	let requestCtx: ExecutionContext | undefined;
	const response = await correlatedErrorResponse(
		await withD1Ledger(
			route,
			async () => {
				// Publication forwards to the subscription object without querying the core store.
				if (route === "POST /__internal/subscriptions/publish")
					return handleInternalSubscriptionPublish(
						stripUntrustedRequestHeaders(request),
						env,
					);
				const {
					withCoreStore,
					trackedExecutionContext,
					TRACKED_CLOSE_DELAY_MS,
				} = await import("@tedix/db/core-store/scope");
				requestCtx = trackedExecutionContext(ctx);
				return withCoreStore(
					env,
					() =>
						worker.fetch(request, env, requestCtx!, traffic, requestStartedAt),
					(promise) => ctx.waitUntil(promise),
					TRACKED_CLOSE_DELAY_MS,
					route,
				);
			},
			{ analytics: { sink: env.D1_REQUESTS, worker: "tedix-mcp" } },
		)
			.then((gatewayResponse) =>
				formatGatewayAuthResponse(
					gatewayResponse,
					new URL(request.url).hostname,
				),
			)
			.catch((error: unknown) => {
				// An exception leaving the Worker is Cloudflare error 1101: an HTML
				// page with no cause. Log the cause and answer as retryable instead.
				log.error("MCP request threw an unhandled exception", {
					event: "router.unhandled_exception",
					outcome: "unavailable",
					...mcpFailureClass(error),
					throwSite: mcpThrowSite(error),
					// The last gateway mark names the stage that threw (`after_auth_done`).
					...(requestCtx && requestPhaseTimings(requestCtx).deadlineReport()),
					error: contentFreeMcpException(error),
				});
				return unexpectedGatewayErrorResponse();
			}),
		traceId,
		false,
	);
	// A 401 to a request with no credential is the OAuth challenge that starts
	// sign-in, not a failure.
	const anonymousAuthChallenge =
		response.status === 401 &&
		!request.headers.has("Authorization") &&
		!request.headers.has("X-API-Key") &&
		!isServiceBinding(request.headers);
	// A 401 for an expired token is the standard refresh challenge: the client
	// replaces the token and retries. A rejected token (bad signature, wrong
	// audience) is still a failure.
	const expiredTokenChallenge =
		response.status === 401 &&
		response.headers.get("X-Tedix-Auth-Reason") === "token_expired";
	if (takeUnmatchedRoute(response)) {
		// Scanner probes (/, /robots.txt, unknown /.well-known/ paths) hit no route.
		log.debug("[MCP] unmatched route", {
			event: "tedix.mcp.unmatched_route",
			traceId: traceIdFromHeaders(response.headers),
			httpStatus: response.status,
			method,
			route: routeLabel,
		});
		void mcpRequest?.body?.cancel().catch(() => {});
	} else if (expiredTokenChallenge) {
		log.info("[MCP] expired token; client asked to refresh", {
			event: "tedix.mcp.token_refresh_challenge",
			traceId: traceIdFromHeaders(response.headers),
			httpStatus: response.status,
			method,
			route: routeLabel,
		});
		void mcpRequest?.body?.cancel().catch(() => {});
	} else if (response.status >= 400 && !anonymousAuthChallenge) {
		const serverError = response.status >= 500;
		const grantReason = logOperationId(
			response.headers.get("X-Tedix-Grant-Reason"),
		);
		const fields = {
			event: "tedix.mcp.error",
			traceId: traceIdFromHeaders(response.headers),
			httpStatus: response.status,
			method,
			route: routeLabel,
			grantReason,
			...(requestCtx && grantReason === "grant_check_timeout"
				? requestPhaseTimings(requestCtx).deadlineReport()
				: {}),
			grantPath: logOperationId(response.headers.get("X-Tedix-Grant-Path")),
			serverHost: serverError ? new URL(request.url).hostname : undefined,
		};
		const headerReason = logOperationId(
			response.headers.get("X-Tedix-Failure-Reason"),
		);
		if (mcpRequest || (serverError && !headerReason)) {
			// A rejected upload or upstream response may still be streaming.
			// Keep any fields we have and log even if the body never arrives.
			const { promise: deadline, resolve } = Promise.withResolvers<undefined>();
			const timer = setTimeout(
				() => resolve(undefined),
				FAILURE_LOG_BODY_BUDGET_MS,
			);
			ctx.waitUntil(
				Promise.all([
					Promise.race([
						mcpRequest ? readMcpFailureFields(mcpRequest) : undefined,
						deadline,
					]),
					Promise.race([
						serverError
							? (headerReason ?? readFailureReason(response))
							: undefined,
						deadline,
					]),
				]).then(([mcpFields, reason]) => {
					clearTimeout(timer);
					log.warn("[MCP] request failed", {
						...fields,
						...mcpFields,
						reason:
							reason ?? (serverError ? "failure_body_unavailable" : undefined),
					});
				}),
			);
		} else {
			log.warn("[MCP] request failed", { ...fields, reason: headerReason });
		}
	} else {
		void mcpRequest?.body?.cancel().catch(() => {});
	}
	if (traffic.door) ctx.waitUntil(traffic.door.record(response));
	return response;
}

export default {
	fetch(
		request: Request,
		env: CloudflareEnv,
		ctx: ExecutionContext,
	): Promise<Response> {
		return fetchWithCorrelation(stripServiceBindingMarker(request), env, ctx);
	},
};
