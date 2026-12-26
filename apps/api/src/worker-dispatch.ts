import { tracing } from "@tedix/worker-kit/tracing";

type AppModule = typeof import("./worker-app");

let appModule: Promise<AppModule> | undefined;
export const loadApp = (fetchEnteredAt?: number): Promise<AppModule> => {
	if (appModule) return appModule;
	if (fetchEnteredAt === undefined) {
		appModule = import("./worker-app");
	} else {
		// Join to the caller's binding span by Cloudflare trace. The app load
		// overlaps the store/schema work; measure it with a platform span
		// because the Worker JavaScript clock only advances after I/O.
		console.info({ event: "api_first_app_load", fetchEnteredAt });
		appModule = tracing.enterSpan(
			"tedix.api.load_app",
			() => import("./worker-app"),
		);
	}
	return appModule;
};

/**
 * The same execution context, with waitUntil work also registered on the
 * request's core-store scope so its Postgres client stays open until that
 * work settles.
 */
export function tracked<
	C extends { waitUntil(promise: Promise<unknown>): void },
>(ctx: C, track: (promise: Promise<unknown>) => void): C {
	return new Proxy(ctx, {
		get(target, key) {
			if (key === "waitUntil")
				return (promise: Promise<unknown>) => {
					track(promise);
					target.waitUntil(promise);
				};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
