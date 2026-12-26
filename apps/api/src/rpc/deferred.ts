import { Lazy } from "@orpc/server";

/**
 * A router, or one procedure of it, whose module loads when a request first
 * calls it. Every new API instance pays for the modules a namespace imports,
 * so parts that page reads never touch stay out of that first load.
 */
export const deferred = <T>(load: () => Promise<T>): Lazy<T> =>
	new Lazy({ meta: {}, loader: async () => ({ default: await load() }) });
