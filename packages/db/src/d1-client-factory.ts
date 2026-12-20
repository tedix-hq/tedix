/**
 * D1 client factories without the D1 schema.
 *
 * `client.ts` initializes the complete platform schema and Relations v2 graph,
 * which a fresh isolate pays for on its first request. Request paths that run
 * on the Postgres core store never build a relational D1 client, so they use
 * this module instead and leave `client.ts` unevaluated. `client.ts` registers
 * its factories here when it loads.
 *
 * `core-store/scope.ts` starts loading `client.ts` when it is evaluated, so a
 * synchronous `coreDb` outside a scope keeps working on D1. A Worker whose
 * every D1 access runs inside `withCoreStore`, which loads the client first,
 * calls `loadD1ClientOnDemand()` before importing the scope to skip that.
 */
import type { createDbClient, createDbSession } from "./client";

/**
 * The bookmark header a client uses to chain sequential consistency across
 * requests. Read it off the request, hand it to `createDbSession`, and write
 * `getBookmark()` back onto the response.
 */
export const D1_BOOKMARK_HEADER = "x-d1-bookmark";

/**
 * How the session's *first* query is routed. Later queries in the same session
 * follow from it, which is what makes the session sequentially consistent.
 *
 * - `first-unconstrained` — any instance, including a replica. Lowest latency.
 * - `first-primary` — the primary. Always current, no latency win.
 */
export type D1SessionConstraint = "first-unconstrained" | "first-primary";

export interface D1ClientFactory {
	createDbClient: typeof createDbClient;
	createDbSession: typeof createDbSession;
}

let factory: D1ClientFactory | undefined;
let onDemand = false;

export function registerD1ClientFactory(loaded: D1ClientFactory): void {
	factory = loaded;
}

export function loadD1ClientOnDemand(): void {
	onDemand = true;
}

/** Start loading `client.ts` unless this Worker loads it on demand. */
export function preloadD1ClientFactory(): void {
	if (!onDemand && !factory) void loadD1ClientFactory().catch(() => {});
}

export function loadedD1ClientFactory(): D1ClientFactory | undefined {
	return factory;
}

/** The relational D1 factories; `client.ts` must already be loaded. */
export function d1ClientFactory(): D1ClientFactory {
	if (!factory)
		throw new Error(
			"@tedix/db/client is not loaded: run D1 work inside withCoreStore or await loadD1ClientFactory()",
		);
	return factory;
}

export async function loadD1ClientFactory(): Promise<D1ClientFactory> {
	if (!factory) await import("./client");
	return d1ClientFactory();
}
