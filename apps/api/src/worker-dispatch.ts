type AppModule = typeof import("./worker-app");

let appModule: Promise<AppModule> | undefined;
export const loadApp = (): Promise<AppModule> => {
	appModule ??= import("./worker-app");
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
