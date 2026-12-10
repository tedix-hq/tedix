import { describe, expect, it } from "vite-plus/test";
import {
	extractMcpApprovedScopeNames,
	extractMcpDefaultGrantedScopeNames,
	isPlatformOperatorMcpResource,
	reconcileMcpPlatformScopes,
} from "./descope-mcp-server-reconcile";

describe("reconcileMcpPlatformScopes", () => {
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
