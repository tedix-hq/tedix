/**
 * Durable per-turn watchdog bound. The kernel's per-LLM-pass abort guards (llm-guard.ts withIdleAbort /
 * AbortSignal.timeout, ~70s) are in-isolate timers: a lost planner handoff or a provider stall followed by
 * hibernation/eviction can leave nothing alive to settle the run. This DO alarm survives isolate death and force-fails
 * the still-running turn. Set well above the
 * worst-case healthy turn (route ≤70s + read-loop ≤80s ≈ 150s) so a legitimately slow turn is never clipped, and well
 * under the 15-min lease so the operator learns fast.
 */
export const KERNEL_TURN_WATCHDOG_SECONDS = 240;

/** A `processTurn` reply indicating the planner was scheduled instead of run inline. */
export const KERNEL_ASYNC_DISPATCH_MARKER = "kernelAsyncDispatched";
export type KernelAsyncDispatch = { [KERNEL_ASYNC_DISPATCH_MARKER]: true };

/**
 * A continuously active kernel may keep running old code after a deploy.
 * When the edge caller reports a different version, reset the object before
 * starting the turn. The saved run and submission let the caller re-drive it.
 */
export function abortIfStaleCode(
	env: CloudflareEnv,
	ctx: Pick<DurableObjectState, "abort">,
	callerVersionId?: string | null,
): void {
	if (!callerVersionId) return;
	const ownVersionId = (env as { CF_VERSION_METADATA?: { id?: string } })
		.CF_VERSION_METADATA?.id;
	if (!ownVersionId || ownVersionId === callerVersionId) return;
	console.warn(
		`[kernel-do] code-update detected (own ${ownVersionId} → deployed ${callerVersionId}); aborting to reload`,
	);
	ctx.abort(`kernel code-update: ${ownVersionId} -> ${callerVersionId}`);
}

export function kernelErrorMessage(value: unknown): string {
	return value instanceof Error ? value.message : String(value);
}

export function withStore<T>(
	env: CloudflareEnv,
	ctx: Pick<DurableObjectState, "waitUntil">,
	fn: () => T | Promise<T>,
): Promise<T> {
	return Promise.all([
		import("@tedix/db/core-store/scope"),
		import("../services/api-log-archive"),
	]).then(([{ withCoreStore }, { withLogArchive }]) =>
		withCoreStore(env, withLogArchive(env, fn), (promise) =>
			ctx.waitUntil(promise),
		),
	);
}
