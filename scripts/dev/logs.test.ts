import { expect, test } from "bun:test";
import { buildQuery, filterGatewayEvents } from "./logs.ts";

test("narrows the gateway results by case-insensitive literal text", () => {
	const { query, gatewayText } = buildQuery([
		"--gateway",
		"--needle",
		"accepted [ok]",
	]);
	expect(query.parameters.needle).toEqual({
		isRegex: true,
		value: expect.stringContaining("mcp_grant_timing"),
	});

	const accepted = {
		source: { _tr: "mcp_grant_timing", status: "Accepted [OK]" },
	};
	const other = { source: { _tr: "mcp_grant_timing", status: "accepted o" } };
	expect(filterGatewayEvents([accepted, other], gatewayText)).toEqual([
		accepted,
	]);
});
