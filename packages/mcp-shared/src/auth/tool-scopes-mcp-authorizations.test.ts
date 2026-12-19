import { describe, expect, it } from "vite-plus/test";
import type { ToolAuthShape } from "./tool-auth-shape";
import { isMcpToolVisibleToCaller } from "./tool-scopes";

const inventory: ToolAuthShape = {
	toolId: "list_mcp_authorizations",
	toolTypeId: "rpc",
	config: { endpoint: "organizations/listMcpAuthorizations" },
	authRequired: true,
	visibility: "private",
	writeCapability: "read",
	annotations: { readOnlyHint: true },
};

describe("human MCP authorization inventory scope", () => {
	it("denies unauthenticated inventory access", () => {
		expect(isMcpToolVisibleToCaller(inventory, "organizations", {}, {})).toBe(
			false,
		);
	});
});
