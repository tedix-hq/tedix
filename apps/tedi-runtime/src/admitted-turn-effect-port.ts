export function guardTurnEffectPort<T extends object>(
	port: T,
	assertAcceptedTurn: () => Promise<unknown> | undefined,
): T {
	return new Proxy(port, {
		get: (target, key) => {
			const value = Reflect.get(target, key, target);
			if (typeof value !== "function") return value;
			if (key === "forRequest")
				return (...args: unknown[]) =>
					guardTurnEffectPort(
						Reflect.apply(value, target, args),
						assertAcceptedTurn,
					);
			return async (...args: unknown[]) => {
				await assertAcceptedTurn();
				return Reflect.apply(value, target, args);
			};
		},
	});
}
