import { expect, test } from "bun:test";
import { buildQuery, compactRow, filterGatewayEvents } from "./logs.ts";

test("keeps JWT failure reason in compact logs", () => {
	const source = { event: "jwt.validation_failed", reason: "expired" };
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

test("keeps the step name so cache budget errors can be counted by step", () => {
	const source = {
		event: "step_budget.exceeded",
		step: "skill_summary_l2_read",
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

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
