import { describe, expect, it } from "vite-plus/test";
import { delegatedMachineScopes, hasScope, resolveTediScopes } from "./scopes";

describe("org_admin capability profile", () => {
	it("is NOT a platform principal — cannot satisfy a bare platform:admin gate", () => {
		// org_admin holds no platform:admin and no wildcard, so a tool that genuinely
		// requires platform:admin (waitlist.*, tenantMembership.*) stays out of reach.
		expect(
			hasScope([...resolveTediScopes("org_admin")], "platform:admin"),
		).toBe(false);
	});
});

describe("delegatedMachineScopes (MCP → machine vocabulary bridge)", () => {
	it("does not turn platform authority into tenant machine capabilities", () => {
		const expanded = delegatedMachineScopes(["platform:admin"]);
		expect(expanded).toEqual([]);
	});
});
