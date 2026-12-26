import { AsyncLocalStorage } from "node:async_hooks";

const querySignal = new AsyncLocalStorage<AbortSignal>();

/** Limit cancellation to the reads issued by this operation. */
export function withQuerySignal<T>(
	signal: AbortSignal | undefined,
	read: () => T,
): T {
	if (!signal) return read();
	signal.throwIfAborted();
	return querySignal.run(signal, read);
}

export function currentQuerySignal(): AbortSignal | undefined {
	return querySignal.getStore();
}
