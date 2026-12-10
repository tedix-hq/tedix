import { describe, expect, it } from "vite-plus/test";
import {
	isMcpToolVisibleToCaller,
	resolveMcpToolRequiredScopes,
} from "./tool-scopes";

function connectedTool(
	writeCapability: "read" | "write" | "destructive" | null,
) {
	return {
		toolId: "vendor__operate_record",
		writeCapability,
		annotations: null,
		config: {
			auth: { type: "connection", connectionId: "vendor-oauth" },
			_aggregateConnectionProviderId: "vendor-oauth",
		},
	};
}

describe("connected-app authorization plane", () => {
	it("does not treat a spoofed marker without connection auth as a grant", () => {
		expect(() =>
			resolveMcpToolRequiredScopes(
				{
					toolId: "vendor__read_record",
					writeCapability: "read",
					config: { _aggregateConnectionProviderId: "vendor-oauth" },
				},
				"vendor",
				{},
			),
		).toThrow(/Missing MCP capability mapping/);
	});
});

describe("reviewed connected reads", () => {
	it("does not let an upstream read-only hint establish read authority", () => {
		const tool = {
			...connectedTool(null),
			annotations: { readOnlyHint: true },
		};
		expect(resolveMcpToolRequiredScopes(tool, "vendor", {})).toEqual([
			"connections.execute",
		]);
		expect(
			isMcpToolVisibleToCaller(
				tool,
				"vendor",
				{},
				{ authType: "oauth", scopes: ["connections.read"] },
			),
		).toBe(false);
	});
});
