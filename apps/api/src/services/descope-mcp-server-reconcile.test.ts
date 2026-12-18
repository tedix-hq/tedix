import { describe, expect, it } from "vite-plus/test";
import {
	extractMcpApprovedScopeNames,
	extractMcpDefaultGrantedScopeNames,
	isPlatformOperatorMcpResource,
	reconcileMcpPlatformScopes,
} from "./descope-mcp-server-reconcile";

describe("reconcileMcpPlatformScopes", () => {
	it("skips null entries and keeps valid connection scopes", () => {
		const approvedScopes = JSON.parse(
			'{"connectionsScopes":[null,"mcp:work.read"]}',
		);
		const { connectionsScopes } = reconcileMcpPlatformScopes(approvedScopes);

		expect(extractMcpApprovedScopeNames(approvedScopes)).toEqual([
			"mcp:work.read",
		]);
		expect(extractMcpDefaultGrantedScopeNames(approvedScopes)).toEqual([
			"mcp:work.read",
		]);
		expect(connectionsScopes).toContainEqual(
			expect.objectContaining({ name: "mcp:work.read" }),
		);
		expect(connectionsScopes).not.toContain(null);
	});

	it("advertises platform authority only for the platform operator resource", () => {
		const tenant = reconcileMcpPlatformScopes({ connectionsScopes: [] });
		const platform = reconcileMcpPlatformScopes(
			{ connectionsScopes: [] },
			{ allowPlatformAdmin: true },
		);

		expect(extractMcpApprovedScopeNames(tenant)).not.toContain(
			"platform:admin",
		);
		expect(extractMcpApprovedScopeNames(platform)).toContain("platform:admin");
		expect(extractMcpDefaultGrantedScopeNames(platform)).not.toContain(
			"platform:admin",
		);
	});
});

it.each([
	"customer",
	"customer-unified",
	"connect-customer",
	"customer-connect",
])("excludes platform authority from customer resource %s", (slug) => {
	expect(isPlatformOperatorMcpResource(slug)).toBe(false);
	const result = reconcileMcpPlatformScopes(
		{ connectionsScopes: [{ name: "platform:admin", optional: true }] },
		{ allowPlatformAdmin: isPlatformOperatorMcpResource(slug) },
	);
	expect(extractMcpApprovedScopeNames(result)).not.toContain("platform:admin");
});
