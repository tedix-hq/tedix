/**
 * Local runtime entry: the API Worker unchanged, with in-memory stand-ins for
 * the Workers rate-limit bindings (the runtime has no `ratelimits` binding).
 * Local proof only. Never use it for a shared or public installation: it
 * allows every request.
 */
import worker from "../src/index";

export * from "../src/index";

const allowAll = { limit: async () => ({ success: true }) };

function withLocalLimiters(env: CloudflareEnv): CloudflareEnv {
	return new Proxy(env as object, {
		get(target, key, receiver) {
			const value = Reflect.get(target, key, receiver);
			if (
				value === undefined &&
				typeof key === "string" &&
				key.endsWith("_RATE_LIMITER")
			)
				return allowAll;
			return value;
		},
	}) as CloudflareEnv;
}

export default {
	...worker,
	fetch: (request: Request, env: CloudflareEnv, ctx: ExecutionContext) =>
		worker.fetch(request, withLocalLimiters(env), ctx),
};
