import { expect, it } from "vite-plus/test";
import { isMcpToolVisibleToCaller } from "./tool-scopes";

it("hides tools with a provider marker but no connection auth even from services", () => {
	expect(
		isMcpToolVisibleToCaller(
			{
				toolId: "vendor__read_record",
				writeCapability: "read",
				config: { _aggregateConnectionProviderId: "vendor-oauth" },
			},
			"vendor",
			{},
			{ authType: "service" },
		),
	).toBe(false);
});

it("requires execute access despite an upstream read-only hint", () => {
	const tool = {
		toolId: "vendor__operate_record",
		writeCapability: null,
		annotations: { readOnlyHint: true },
		config: {
			auth: { type: "connection", connectionId: "vendor-oauth" },
			_aggregateConnectionProviderId: "vendor-oauth",
		},
	};

	const visibleWith = (scope: string) =>
		isMcpToolVisibleToCaller(
			tool,
			"vendor",
			{},
			{ authType: "oauth", scopes: [scope] },
		);
	expect(visibleWith("connections.execute")).toBe(true);
	expect(visibleWith("connections.read")).toBe(false);
});
