import { describe, expect, it } from "vite-plus/test";

import { issueGatewayBrowserToken } from "./gateway-browser-token";
import type { GatewayBrowserTokenError } from "./gateway-browser-token-shared";
import { verifyGatewayBrowserToken } from "./gateway-browser-token-verify";
import { assertSignedPortableRouteCall } from "./signed-portable-route";

describe("signed provider route", () => {
	const route = {
		id: "order_detail",
		pathname: "/orders/42",
		entity: { type: "order", id: "42" },
		bindings: {
			"acme.orders_get": { orderId: "42" },
			"acme.orders_update": { orderId: "42" },
			"acme.orders_preview_update": { orderId: "42" },
			"acme.orders_get_after_update": { orderId: "42" },
		},
	};

	it("round-trips the exact route and denies cross-route or cross-target calls", async () => {
		const token = await issueGatewayBrowserToken({
			expiresAt: Math.floor(Date.now() / 1000) + 60,
			secret: "route-secret",
			subject: "host:operator",
			tediId: "tedi_route",
			portableWebMcpCallables: Object.keys(route.bindings),
			portableRoute: route,
		});
		const claims = await verifyGatewayBrowserToken(token, {
			expectedTediId: "tedi_route",
			secret: "route-secret",
		});
		expect(claims.portableRoute).toEqual(route);
		expect(() =>
			assertSignedPortableRouteCall(route, "acme.orders_get", {
				orderId: "42",
			}),
		).not.toThrow();
		for (const callable of [
			"acme.orders_update",
			"acme.orders_preview_update",
			"acme.orders_get_after_update",
		])
			expect(() =>
				assertSignedPortableRouteCall(route, callable, { orderId: "43" }),
			).toThrow(/route or target mismatch/);
		expect(() =>
			assertSignedPortableRouteCall(route, "acme.other_route", {
				orderId: "42",
			}),
		).toThrow(/route or target mismatch/);
		expect(() =>
			assertSignedPortableRouteCall(route, "acme.orders_get", {}),
		).toThrow(/route or target mismatch/);
	});

	it("rejects an expired route assertion with its browser token", async () => {
		const token = await issueGatewayBrowserToken({
			expiresAt: Math.floor(Date.now() / 1000) - 1,
			issuedAt: Math.floor(Date.now() / 1000) - 60,
			secret: "route-secret",
			subject: "host:operator",
			tediId: "tedi_route",
			portableRoute: route,
		});
		await expect(
			verifyGatewayBrowserToken(token, {
				expectedTediId: "tedi_route",
				secret: "route-secret",
			}),
		).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
	});
});

describe("gateway browser tokens", () => {
	it("rejects a token scoped to another tenant", async () => {
		const token = await issueGatewayBrowserToken({
			expiresAt: Math.floor(Date.now() / 1000) + 60,
			secret: "test-secret",
			subject: "user_123",
			tediId: "tedi_123",
			tenantId: "org_tedix",
		});

		await expect(
			verifyGatewayBrowserToken(token, {
				expectedTediId: "tedi_123",
				expectedTenantId: "org_other",
				secret: "test-secret",
			}),
		).rejects.toMatchObject({
			code: "TENANT_SCOPE_MISMATCH",
		} satisfies Partial<GatewayBrowserTokenError>);
	});
});
