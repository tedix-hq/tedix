import { expect, test } from "bun:test";
import { buildQuery, compactRow, filterGatewayEvents } from "./logs.ts";

test("keeps safe context source failure diagnostics in compact logs", () => {
	const source = {
		component: "tedi-runtime-context",
		event: "tedi.context.source_failed",
		source: "memory_recall",
		operation: "query",
		exception: { type: "Error", cause: { type: "TypeError" } },
		messageClass: ["timed out"],
	};
	const row = JSON.parse(compactRow({ source, timestamp: 0 }));
	expect(row).toMatchObject({
		event: "tedi.context.source_failed",
		source: "memory_recall",
		operation: "query",
		exceptionType: "Error",
		messageClass: ["timed out"],
	});
	expect(row).not.toHaveProperty("exception");
});

test("keeps the method, path, and status on API warnings without response metadata", () => {
	const source = {
		event: "tedix.api.error",
		message: "[API] request failed",
		method: "POST",
		path: "/rpc/work/get",
		httpStatus: 403,
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

test("keeps the MCP failure status, route and tool on console events", () => {
	const source = {
		event: "tedix.mcp.error",
		message: "[MCP] request failed",
		httpStatus: 403,
		method: "POST",
		path: "/mcp",
		mcpMethod: "tools/call",
		toolName: "work_get",
	};
	const { toolName, ...fields } = source;
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject({
		...fields,
		tool: toolName,
	});
});

test("keeps JWT failure reason and client label in compact logs", () => {
	const source = {
		event: "jwt.validation_failed",
		reason: "expired",
		client: "machine-tools",
		cliVersion: "1.2.3+abcdef012",
	};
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

test("keeps the specific budget name on facet stop events", () => {
	const source = {
		event: "tedi.facet.budget_stopped",
		surface: "conversation",
		reason: "delegation_budget",
		budgetName: "delegation_tool_calls",
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

test("keeps the organization and byte count for skill cache measurements", () => {
	const source = {
		event: "skill_cache.payload_measured",
		organizationId: "org-example",
		appCount: 51,
		payloadBytes: 4301,
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

test("uses the thrown error as the title for Worker exceptions", () => {
	const resetMessage =
		"Durable Object's isolate exceeded its memory limit and was reset.";
	const row = JSON.parse(
		compactRow(
			{
				source: {
					message:
						"Sun Dec 13 2026 17:27:26 GMT+0000 (Coordinated Universal Time)",
				},
				timestamp: 0,
				$workers: { outcome: "exception" },
			},
			{ errorName: "Error", errorMessage: resetMessage },
		),
	);
	expect(row.message).toBe(resetMessage);
	expect(row.errorMessage).toBe(resetMessage);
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

test("keeps decision card face failure and retry diagnostics", () => {
	const source = {
		event: "decision_card_face.generation_failed",
		reason: "invalid_copy:body",
		checks: ["invalid_copy:face_word_limit", "invalid_copy:body"],
		cardType: "question",
		model: "fixture/writer",
		promptChars: 4200,
		fingerprint: "f".repeat(64),
		generationAttempt: 2,
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

test("keeps the reason and exception type on skill ranking failures", () => {
	const source = {
		event: "jev.skill_ranking_failed",
		level: "warn",
		reason: "timeout",
		exception: { type: "Error", cause: { type: "Error" } },
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject({
		event: "jev.skill_ranking_failed",
		reason: "timeout",
		exception: { type: "Error", cause: { type: "Error" } },
	});
});
