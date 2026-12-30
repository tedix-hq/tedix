/**
 * The two access checks the MCP gateway asks for before a signed-in call. They
 * run in a small Worker of their own (apps/gateway-auth); the code that opens
 * the core store for them stays here, with the procedures it serves.
 */
import {
	preconnectCoreStore,
	trackedExecutionContext,
	withCoreStore,
} from "@tedix/db/core-store/scope";
import { withD1Ledger } from "@tedix/db/d1-ledger";
import { postgresSchemaIssue, schemaCheckPending } from "./core-schema";
import { bindMcpServicePrincipal } from "./service-principal";

type Check = {
	load: () => Promise<{
		default: {
			fetch(
				request: Request,
				env: CloudflareEnv,
				ctx: ExecutionContext,
			): Response | Promise<Response>;
		};
	}>;
	/** Load the check while the schema lookup runs. */
	loadEarly: boolean;
	/** Per-attempt Postgres connect limit; unset uses the store's default. */
	connectTimeoutMs?: number;
	/** False opens a client without `db.query.*`, which costs less CPU. */
	relational: boolean;
};

const CHECKS: Readonly<Record<string, Check>> = {
	"/rpc/organizations/verifyMultiOrgMcpGrant": {
		load: () => import("./http/mcp-grant-app"),
		loadEarly: true,
		relational: false,
	},
	"/rpc/externalAgentIdentity/resolveSessionAuth": {
		load: () => import("./http/mcp-session-auth-app"),
		loadEarly: false,
		// Two default 5 s connect attempts alone can use up the gateway's whole
		// budget. Leave it time to retry this read on a fresh request.
		connectTimeoutMs: 1_500,
		relational: true,
	},
};

/**
 * Prepare a new instance for the check that follows: load the shared code and
 * confirm the schema. The gateway sends this when a call arrives, so its own
 * start-up and this one overlap. It reads no identity and decides nothing; the
 * check itself still runs in full. Only the grant app loads early, because
 * code for the rarer session check would hold up a waiting grant check.
 */
async function wake(env: CloudflareEnv, ctx: ExecutionContext) {
	await Promise.all([
		postgresSchemaIssue(env, ctx),
		import("./http/mcp-grant-app"),
	]);
	return new Response(null, { status: 204 });
}

/** Call only for a request that arrived on the gateway's own service binding. */
export async function serveGatewayCheck(
	request: Request,
	env: CloudflareEnv,
	ctx: ExecutionContext,
): Promise<Response> {
	const { pathname } = new URL(request.url);
	if (request.method === "POST" && pathname === "/wake") return wake(env, ctx);
	const check =
		request.method === "POST" && Object.hasOwn(CHECKS, pathname)
			? CHECKS[pathname]
			: undefined;
	if (!check) return new Response("Not Found", { status: 404 });
	bindMcpServicePrincipal(request);
	const early = check.loadEarly ? check.load() : undefined;
	early?.catch(() => {});
	const label = `POST ${pathname}`;
	return withD1Ledger(
		label,
		() =>
			withCoreStore(
				env,
				async () => {
					// Dispatch only after the schema check: a missing migration
					// refuses the request.
					const schemaReady = postgresSchemaIssue(env, ctx);
					// A wake can own the pending ledger read. Its socket cannot
					// serve this request. Connect now, but send no grant SQL yet.
					if (early && schemaCheckPending()) preconnectCoreStore();
					const issue = await schemaReady;
					if (issue) return Response.json(issue, { status: 503 });
					const { default: app } = await (early ?? check.load());
					return app.fetch(request, env, trackedExecutionContext(ctx));
				},
				(promise) => ctx.waitUntil(promise),
				// Both checks await every query and defer only through the tracked
				// context, so the client closes as soon as that work settles.
				0,
				label,
				false,
				undefined,
				check.connectTimeoutMs,
				check.relational,
			),
		{ maxInFlight: 6 },
	);
}
