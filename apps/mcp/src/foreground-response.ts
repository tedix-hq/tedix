const foregroundResponses = new WeakMap<object, Promise<void>>();

export function foregroundResponseReady(
	ctx: object,
): Promise<void> | undefined {
	return foregroundResponses.get(ctx);
}

/** Give authentication and routing priority over stale cache refreshes. */
export async function deferRefreshUntilResponse(
	ctx: object,
	respond: () => Promise<Response>,
): Promise<Response> {
	const ready = Promise.withResolvers<void>();
	foregroundResponses.set(ctx, ready.promise);
	try {
		return await respond();
	} finally {
		foregroundResponses.delete(ctx);
		ready.resolve();
	}
}
