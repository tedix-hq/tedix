import { resolveTediScopes } from "@tedix/auth/app-assignment-policy";
import type { App } from "@tedix/db/schema/apps";
import { describe, expect, it } from "vite-plus/test";
import {
	constrainToApprovedMcpServerScopes,
	isTediCapabilityDowngrade,
	resolveTediAihClientScopesForApp,
} from "./tedi-aih-scopes";

it("keeps only scopes admitted by the target Descope Resource", () => {
	expect(
		constrainToApprovedMcpServerScopes(
			["mcp:work.admin", "mcp:settings.admin", "platform:admin"],
			{
				connectionsScopes: [
					{ name: "mcp:work.admin" },
					{ name: "platform:admin" },
				],
			},
		),
	).toEqual(["mcp:work.admin", "platform:admin"]);
});

function appWithMcpConfig(mcpConfig: Record<string, unknown>): App {
	return {
		id: "app-1",
		name: "Test App",
		slug: "test-app",
		organizationId: "org-1",
		metadata: { mcpConfig },
	} as App;
}

describe("resolveTediAihClientScopesForApp", () => {
	it("does not grant admin scopes to standard operators or write scopes to observers", () => {
		const app = appWithMcpConfig({
			upstreamMcpUrl: "https://cto.tedi.tedix.dev/mcp",
		});

		const standardScopes = resolveTediAihClientScopesForApp({
			app,
			role: "operator",
			tedi: { mcpCapabilityProfile: "standard" },
		});
		expect(standardScopes).toEqual(
			[...resolveTediScopes("standard"), "tedi:admin"].sort(),
		);
		expect(standardScopes).not.toContain("mcp:work.admin");

		const observerScopes = resolveTediAihClientScopesForApp({
			app,
			role: "observer",
			tedi: { mcpCapabilityProfile: "platform_admin" },
		});
		expect(observerScopes).not.toContain("tedi:admin");
		expect(observerScopes.every((scope) => scope.endsWith(".read"))).toBe(true);
	});

	it.each(["tedi.tedix.dev", "tedi.tedix.tech", "cto.tedi.tedix.tech"])(
		"grants bridge operator scopes to https://%s",
		(hostname) => {
			const app = appWithMcpConfig({ upstreamMcpUrl: `https://${hostname}` });

			expect(
				resolveTediAihClientScopesForApp({
					app,
					role: "operator",
					tedi: { mcpCapabilityProfile: "standard" },
				}),
			).toEqual([...resolveTediScopes("standard"), "tedi:admin"].sort());
		},
	);

	it("limits HTTP upstreams to configured app scopes even on a tedi host", () => {
		const app = appWithMcpConfig({
			upstreamMcpUrl: "http://cto.tedi.tedix.dev/mcp",
			toolScopes: { observe: ["mcp:observe.read"] },
		});

		const scopes = resolveTediAihClientScopesForApp({
			app,
			role: "operator",
			tedi: { mcpCapabilityProfile: "standard" },
		});
		expect(scopes.filter((scope) => scope.startsWith("mcp:"))).toEqual([
			"mcp:observe.read",
		]);
		expect(scopes).not.toContain("tedi:admin");
	});

	it("keeps an app that lists only writing write-only", () => {
		expect(
			resolveTediAihClientScopesForApp({
				app: appWithMcpConfig({
					toolScopes: { messaging: ["mcp:messaging.write"] },
				}),
				role: "operator",
				tedi: { mcpCapabilityProfile: "org_admin" },
			}).filter((scope) => scope.startsWith("mcp:")),
		).toEqual(["mcp:messaging.write"]);
	});

	it("does not broaden aggregate Tedi observers to Work writes", () => {
		const app = appWithMcpConfig({
			descopeResourceId: "MS-acme",
			aggregateTedis: [{ slug: "acme-operator", namespace: "operator" }],
			toolScopes: { observe: ["mcp:observe.read"] },
		});

		expect(
			resolveTediAihClientScopesForApp({
				app,
				role: "observer",
				tedi: { mcpCapabilityProfile: "platform_admin" },
			}),
		).toEqual(["connections.read", "mcp:observe.read"]);
	});
});

describe("isTediCapabilityDowngrade", () => {
	it("flags every scope-dropping move so the managed client sheds scopes", () => {
		expect(isTediCapabilityDowngrade("org_admin", "standard")).toBe(true);
		expect(isTediCapabilityDowngrade("platform_admin", "org_admin")).toBe(true);
		expect(isTediCapabilityDowngrade("org_admin", null)).toBe(true);
	});

	it("does not flag upgrades or no-ops", () => {
		expect(isTediCapabilityDowngrade("standard", "org_admin")).toBe(false);
		expect(isTediCapabilityDowngrade("org_admin", "org_admin")).toBe(false);
		expect(isTediCapabilityDowngrade("standard", null)).toBe(false);
	});
});
