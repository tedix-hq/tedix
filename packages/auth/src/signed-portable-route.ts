import { GatewayBrowserTokenError } from "./gateway-browser-token-shared";

export interface SignedPortableRoute {
	id: string;
	pathname: string;
	routeKey?: string;
	params?: Record<string, string | number | boolean>;
	entity?: { type: string; id: string };
	/** Exact argument values derived from the provider server's route assertion. */
	bindings: Record<string, Record<string, string | number | boolean>>;
}

export function assertSignedPortableRouteCall(
	route: SignedPortableRoute,
	callable: string,
	args: Record<string, unknown>,
): void {
	const bound = route.bindings[callable];
	if (
		!bound ||
		Object.entries(bound).some(
			([argument, expected]) =>
				!Object.hasOwn(args, argument) || args[argument] !== expected,
		)
	)
		throw new GatewayBrowserTokenError(
			"Portable WebMCP route or target mismatch",
			"PORTABLE_ROUTE_MISMATCH",
		);
}

export function readPortableRoute(
	value: unknown,
): SignedPortableRoute | undefined {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new GatewayBrowserTokenError(
			"Invalid portable route claim",
			"INVALID_PORTABLE_ROUTE",
		);
	const route = value as Record<string, unknown>;
	if (
		typeof route.id !== "string" ||
		!/^[a-z][a-z0-9_-]{0,79}$/.test(route.id) ||
		typeof route.pathname !== "string" ||
		!route.pathname.startsWith("/") ||
		route.pathname.startsWith("//") ||
		route.pathname.includes("?") ||
		route.pathname.length > 500 ||
		(route.routeKey !== undefined &&
			(typeof route.routeKey !== "string" || route.routeKey.length > 120)) ||
		!route.bindings ||
		typeof route.bindings !== "object" ||
		Array.isArray(route.bindings)
	)
		throw new GatewayBrowserTokenError(
			"Invalid portable route claim",
			"INVALID_PORTABLE_ROUTE",
		);
	if (route.entity !== undefined) {
		const entity = route.entity as Record<string, unknown>;
		if (
			!entity ||
			typeof entity !== "object" ||
			Array.isArray(entity) ||
			typeof entity.type !== "string" ||
			!/^[A-Za-z0-9_.:-]{1,64}$/.test(entity.type) ||
			typeof entity.id !== "string" ||
			!/^[A-Za-z0-9_.:-]{1,128}$/.test(entity.id)
		)
			throw new GatewayBrowserTokenError(
				"Invalid portable route target",
				"INVALID_PORTABLE_ROUTE",
			);
	}
	if (route.params !== undefined) {
		if (
			!route.params ||
			typeof route.params !== "object" ||
			Array.isArray(route.params) ||
			Object.keys(route.params).length > 24 ||
			Object.entries(route.params).some(
				([key, item]) =>
					!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key) ||
					(typeof item !== "string" &&
						typeof item !== "number" &&
						typeof item !== "boolean") ||
					(typeof item === "string" && item.length > 200) ||
					(typeof item === "number" && !Number.isFinite(item)),
			)
		)
			throw new GatewayBrowserTokenError(
				"Invalid portable route parameters",
				"INVALID_PORTABLE_ROUTE",
			);
	}
	const entries = Object.entries(route.bindings);
	if (
		entries.length > 100 ||
		entries.some(
			([callable, args]) =>
				!/^[a-z][a-z0-9_]{1,127}\.[a-z][a-z0-9_]{1,127}$/.test(callable) ||
				!args ||
				typeof args !== "object" ||
				Array.isArray(args) ||
				Object.keys(args).length > 50 ||
				Object.entries(args).some(
					([key, item]) =>
						!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(key) ||
						!["string", "number", "boolean"].includes(typeof item) ||
						(typeof item === "number" && !Number.isFinite(item)),
				),
		)
	)
		throw new GatewayBrowserTokenError(
			"Invalid portable route bindings",
			"INVALID_PORTABLE_ROUTE",
		);
	return route as unknown as SignedPortableRoute;
}
