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

it("denies org admins access to platform administration", () => {
	expect(hasScope([...resolveTediScopes("org_admin")], "platform:admin")).toBe(
		false,
	);
});

it("does not turn platform authority into tenant machine capabilities", () => {
	expect(delegatedMachineScopes(["platform:admin"])).toEqual([]);
});
