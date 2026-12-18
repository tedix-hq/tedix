import { describe, expect, it } from "vite-plus/test";
import {
	delegatedMachineScopes,
	hasScope,
	isTediMcpToolReadOnly,
	requiredTediMcpToolScope,
	resolveTediScopes,
} from "./scopes";

describe("tedi MCP read scopes", () => {
	it.each([
		["conversation_get", "tedi:channel.read"],
		["conversations_list", "tedi:channel.read"],
		["mcp_read_resource", "tedi:skills.read"],
		["mcp_directory_read", "tedi:skills.read"],
	])("preserves read access for %s", (toolName, scope) => {
		expect(isTediMcpToolReadOnly(toolName)).toBe(true);
		expect(requiredTediMcpToolScope(toolName)).toBe(scope);
	});

	it.each([
		"conversation_delete",
		"conversations_delete",
		"mcp_call_tool",
		"mcp_read_resource_override",
	])("requires write access for %s", (toolName) => {
		expect(isTediMcpToolReadOnly(toolName)).toBe(false);
		expect(requiredTediMcpToolScope(toolName)).toBe("tedi:config.write");
	});
});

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
