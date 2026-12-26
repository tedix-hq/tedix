import { releaseManifest } from "@tedix/api-contract/utils/release-manifest";
import {
	latestRequiredCoreMigration,
	postgresSchemaIssue,
} from "./core-schema";
import { getServiceBindingPrincipal } from "./service-principal";
import { loadApp, tracked } from "./worker-dispatch";

export function firstCoreQueryTimingStart(method: string, pathname: string) {
	return method === "POST" &&
		(pathname === "/rpc/tedis/get" ||
			pathname === "/rpc/tedis/listRuntimeMetaBySlugs" ||
			pathname === "/rpc/cognitiveRuntime/recordEvent")
		? Date.now()
		: undefined;
}

export function isWorkAttemptHeartbeat(method: string, pathname: string) {
	// Heartbeat awaits the lease write. Request waitUntil work is tracked.
	return method === "POST" && pathname === "/rpc/workItems/heartbeatAttempt";
}

const VERIFY_HUMAN_MCP_GRANT_PATH = "/rpc/organizations/verifyMultiOrgMcpGrant";
const RESOLVE_SESSION_AUTH_PATH =
	"/rpc/externalAgentIdentity/resolveSessionAuth";
const loadMcpGrantApp = () => import("./http/mcp-grant-app");
const loadSessionAuthApp = () => import("./http/mcp-session-auth-app");
// Two default 5 s connect attempts alone can exhaust the entire MCP auth
// budget. Leave time for the edge to retry this read on a fresh API request.
const SESSION_AUTH_CONNECT_TIMEOUT_MS = 1_500;

function mcpAppLoader(pathname: string) {
	switch (pathname) {
		case VERIFY_HUMAN_MCP_GRANT_PATH:
			return loadMcpGrantApp;
		case RESOLVE_SESSION_AUTH_PATH:
			return loadSessionAuthApp;
		case "/rpc/apps/getBySlugWithTools":
			return () => import("./http/mcp-app-discovery-app");
		default:
			return undefined;
	}
}

/**
 * Gateway reads whose handlers await every query and schedule background work
 * only through the tracked context. Their Postgres client closes once tracked
 * work settles, without the grace for untracked work: that 250 ms was most of
 * each call's Worker wall time (skills p50 310 ms with a 33 ms handler;
 * session auth p50 357 ms, 15 Dec). The MCP grant check runs on nearly every
 * Connect request; its only deferred write goes through the tracked `waitUntil`.
 */
export const NO_CLOSE_GRACE_RPC_PATHS: ReadonlySet<string> = new Set([
	VERIFY_HUMAN_MCP_GRANT_PATH,
	"/rpc/skills/listByApp",
	"/rpc/skills/listSummariesByApps",
	RESOLVE_SESSION_AUTH_PATH,
]);

/**
 * Catalog reads that write nothing. When a cold schema check loses its
 * Postgres connection, the schema is unknown rather than behind; the pool
 * drops the dead client, so these reads run on a fresh connection instead of
 * refusing with 503. A ledger that is behind still refuses them.
 */
const SCHEMA_UNAVAILABLE_TOLERANT_READ_PATHS: ReadonlySet<string> = new Set([
	"/rpc/apps/getBySlugWithTools",
	"/rpc/skills/listByApp",
	"/rpc/skills/listSummariesByApps",
]);

export async function serveFetch(
	request: Request,
	env: CloudflareEnv,
	ctx: ExecutionContext,
): Promise<Response> {
	const { pathname } = new URL(request.url);
	const firstQueryTimingStart = firstCoreQueryTimingStart(
		request.method,
		pathname,
	);
	if (pathname === "/release-manifest.json") {
		const headers = { "Cache-Control": "no-store" };
		if (request.method !== "GET")
			return new Response(null, {
				status: 405,
				headers: { ...headers, Allow: "GET" },
			});
		const manifest = releaseManifest({
			repository: env.RELEASE_REPOSITORY,
			commitSha: env.GIT_SHA,
			surface: "api",
			deploymentRunId: env.SHIP_RUN_ID,
		});
		return Response.json(
			manifest ?? { error: "Release metadata is unavailable" },
			{ status: manifest ? 200 : 503, headers },
		);
	}
	// Report settings and schema readiness without evaluating the app graph.
	if (request.method === "GET" && pathname === "/health") {
		const { fleetAuthorityModeIssue } = await import("./lib/fleet-authority");
		const issue =
			fleetAuthorityModeIssue(env) ?? (await postgresSchemaIssue(env, ctx));
		// deployedSha is the unauthenticated answer to "is my commit live".
		// Deploy job conclusions are not: a superseded deploy exits 0 having
		// shipped nothing, so green means "ran", not "shipped".
		return Response.json(
			{
				status: issue ? "error" : "ok",
				service: "api",
				deployedSha: String(env.GIT_SHA || "unknown"),
				timestamp: new Date().toISOString(),
				requiredMigration: latestRequiredCoreMigration,
				...issue,
			},
			{ status: issue ? 503 : 200, headers: { "Cache-Control": "no-store" } },
		);
	}
	// The general app still starts loading alongside the store modules.
	let loadRequestApp =
		request.method === "POST" &&
		getServiceBindingPrincipal(request) === "mcp-edge"
			? mcpAppLoader(pathname)
			: undefined;
	const loadAfterSchemaCheck = loadRequestApp === loadSessionAuthApp;
	if (!loadRequestApp) {
		const appReady = loadApp();
		appReady.catch(() => {});
		loadRequestApp = () => appReady;
	}
	const [
		{ withD1Ledger },
		{ withCoreStore, trackCoreStoreWork, TRACKED_CLOSE_DELAY_MS },
	] = await Promise.all([
		import("@tedix/db/d1-ledger"),
		import("@tedix/db/core-store/scope"),
	]);
	return withD1Ledger(
		`${request.method} ${pathname}`,
		() =>
			withCoreStore(
				env,
				async () => {
					// Overlap the grant app's cold evaluation with the schema lookup.
					// Only dispatch after readiness, so the grant can reuse the ledger
					// connection and a missing migration still refuses the request.
					const schemaReady = postgresSchemaIssue(env, ctx);
					const appReady = loadAfterSchemaCheck ? undefined : loadRequestApp();
					appReady?.catch(() => {});
					const issue = await schemaReady;
					if (
						issue &&
						!(
							issue.error === "schema_check_unavailable" &&
							request.method === "POST" &&
							SCHEMA_UNAVAILABLE_TOLERANT_READ_PATHS.has(pathname)
						)
					)
						return Response.json(issue, { status: 503 });
					const { default: handlers } = await (appReady ?? loadRequestApp());
					return handlers.fetch(request, env, tracked(ctx, trackCoreStoreWork));
				},
				(promise) => ctx.waitUntil(promise),
				// Tedi reads and runtime events schedule background work only through the
				// tracked context.
				firstQueryTimingStart !== undefined ||
					isWorkAttemptHeartbeat(request.method, pathname) ||
					NO_CLOSE_GRACE_RPC_PATHS.has(pathname)
					? 0
					: TRACKED_CLOSE_DELAY_MS,
				`${request.method} ${pathname}`,
				false,
				firstQueryTimingStart,
				loadRequestApp === loadSessionAuthApp
					? SESSION_AUTH_CONNECT_TIMEOUT_MS
					: undefined,
				// A grant check uses query builders only.
				loadRequestApp !== loadMcpGrantApp,
			),
		{
			maxInFlight: 6,
			analytics: { sink: env.D1_REQUESTS, worker: "tedix-api" },
		},
	);
}
