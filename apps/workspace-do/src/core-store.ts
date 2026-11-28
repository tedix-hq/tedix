import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import {
	TRACKED_CLOSE_DELAY_MS,
	trackCoreStoreWork,
	withCoreStore,
} from "@tedix/db/core-store/scope";

interface WaitUntilContext {
	waitUntil(promise: Promise<unknown>): void;
}

/**
 * The workspace object's core-store scope. A Postgres scope stays open until
 * the object's tracked waitUntil work settles, matching the API's request
 * scopes; without that, socket fan-out and turn follow-ups query a closed pool.
 */
export function withWorkspaceCoreStore<T>(
	env: CoreStoreEnv,
	ctx: WaitUntilContext,
	fn: () => T | Promise<T>,
	fresh = false,
): Promise<T> {
	return withCoreStore(
		env,
		fn,
		(promise) => ctx.waitUntil(promise),
		TRACKED_CLOSE_DELAY_MS,
		"workspace-do",
		fresh,
	);
}

/** waitUntil work that may still query the scope's Postgres client. */
export function trackWorkspaceWaitUntil(
	ctx: WaitUntilContext,
	promise: Promise<unknown>,
): void {
	trackCoreStoreWork(promise);
	ctx.waitUntil(promise);
}
