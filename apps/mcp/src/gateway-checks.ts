import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { hedgeSlowCheck } from "./lib/hedge-slow-check";
import { createMcpLogger } from "./log";

const log = createMcpLogger("mcp.gateway_checks");

/** Enough to spread the checks, few enough that each one is asked every few seconds. */
const CHECKER_COUNT = 4;
/** 99% of checks answer in under 0.5 s; a slower one is probably still starting. */
const SECOND_CHECKER_AFTER_MS = 1_000;

const checkers = new WeakMap<Fetcher, Fetcher>();

/**
 * `GATEWAY_AUTH`, run away from this instance. Cloudflare runs a service
 * binding on its caller's thread, so a `gateway-auth` instance that starts for
 * a call stops the gateway serving that call: timers, cache reads and the app
 * lookup all wait. All 15 refusals at the four-second deadline in the 24 hours
 * to 1 Jan 2027 18:10 UTC had such a start (2 to 9 s of CPU); none of the 80
 * equally slow gateway starts without one was refused.
 *
 * A few Durable Objects make the binding call instead. Every gateway instance
 * shares them, so they stay warm, and a slow one holds up only itself: another
 * object is asked after a second, or at once if the first fails. The checks are
 * already safe to repeat. If the objects cannot be reached, the binding is
 * called from here.
 */
export function gatewayChecks(
	env: Pick<CloudflareEnv, "GATEWAY_AUTH" | "MCP_SUBSCRIPTIONS">,
): Fetcher {
	const direct = env.GATEWAY_AUTH;
	// The namespace is optional in a self-hosted installation.
	if (!env.MCP_SUBSCRIPTIONS) return direct;
	const existing = checkers.get(direct);
	if (existing) return existing;
	const remote = {
		async fetch(input: RequestInfo | URL, init?: RequestInit) {
			const request = new Request(input, init);
			const body = await request.arrayBuffer();
			const copy = () =>
				new Request(request.url, {
					method: request.method,
					headers: request.headers,
					body,
				});
			const first = Math.floor(Math.random() * CHECKER_COUNT);
			const ask = (offset: number): Promise<Response> =>
				durableObjectStubByName(
					env.MCP_SUBSCRIPTIONS,
					env,
					`gateway-checks:${(first + offset) % CHECKER_COUNT}`,
				).fetch(copy());
			const again = (reason: "failed" | "slow", offset: number) => {
				log.warn("Gateway check sent to a second checker", {
					event: "gateway_check.second_checker",
					reason,
				});
				return ask(offset);
			};
			try {
				return await hedgeSlowCheck(
					ask(0).catch(() => again("failed", 1)),
					Number.POSITIVE_INFINITY,
					() => again("slow", 2),
					(response) => response.status < 500,
					SECOND_CHECKER_AFTER_MS,
				);
			} catch {
				return direct.fetch(copy());
			}
		},
	} as Fetcher;
	checkers.set(direct, remote);
	return remote;
}

/** Inside a checker object: `gateway-auth` itself refuses every other path. */
export function isGatewayCheck(pathname: string): boolean {
	return pathname.startsWith("/rpc/");
}
