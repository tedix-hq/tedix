import { describe, expect, it } from "vite-plus/test";
import {
	RUN_ERROR_HEADLINE_LENGTH,
	plainRunErrorReason,
	summarizeRunError,
} from "./run-error";

describe("plainRunErrorReason", () => {
	it("unwraps a Code Mode failure envelope to the failed tool and its error", () => {
		const stored = `Error: McpToolError: MCP tool error: {"executionId":"00000000-0000-4000-8000-0000000000a2","partial":true,"failures":[{"tool":"crm.list_accounts","error":"SERVICE_UNAVAILABLE {\\"traceId\\":\\"7f3a9c\\"}"}],"result":{`;
		expect(plainRunErrorReason(stored)).toBe(
			"crm.list_accounts failed: Service unavailable",
		);
	});

	it("reads the reason field out of a stored JSON error", () => {
		expect(
			plainRunErrorReason(
				'{"code":"SERVICE_UNAVAILABLE","traceId":"7f3a9c","message":"The CRM is down for maintenance"}',
			),
		).toBe("The CRM is down for maintenance");
		expect(plainRunErrorReason('{"error":{"code":"BAD_REQUEST"}}')).toBe(
			"Bad request",
		);
	});

	it("drops exception framing, machine codes and JSON tails", () => {
		expect(
			plainRunErrorReason(
				'Error: McpToolError: MCP tool error: BAD_REQUEST: Input validation failed: (root): Unrecognized key: "tediId"',
			),
		).toBe('Input validation failed: (root): Unrecognized key: "tediId"');
		expect(plainRunErrorReason("SERVICE_UNAVAILABLE")).toBe(
			"Service unavailable",
		);
		expect(plainRunErrorReason('Error: fetch failed {"traceId":"abc"}')).toBe(
			"fetch failed",
		);
	});

	it("says a refused tool call in plain words", () => {
		expect(
			plainRunErrorReason(
				"NonRetryableError: WORKFLOW_TOOLS_REFUSED: the workflow asked for tools outside its grant",
			),
		).toBe("Access to a tool it needs was refused.");
	});

	it("returns null when nothing readable remains", () => {
		expect(plainRunErrorReason(null)).toBeNull();
		expect(plainRunErrorReason("   ")).toBeNull();
		expect(plainRunErrorReason('{\n  "traceId": "abc"\n}')).toBeNull();
	});
});

describe("summarizeRunError", () => {
	it("names the failed tool call instead of the envelope preamble", () => {
		const stored = `Error: McpToolError: MCP tool error: {
  "executionId": "00000000-0000-4000-8000-0000000000a2",
  "partial": true,
  "failures": [
    {
      "tool": "cto.work_item_create",
      "error": "BAD_REQUEST: Input validation failed: (root): Unrecognized key: \\"tediId\\""
    }
  ],
  "result": {`;
		expect(summarizeRunError(stored)).toBe(
			'cto.work_item_create failed: Input validation failed: (root): Unrecognized key: "tediId"',
		);
	});

	it("keeps a plain error on one bounded line", () => {
		expect(summarizeRunError("Error: boom\n  at step")).toBe("boom");
		expect(summarizeRunError("x".repeat(500))?.length).toBe(300);
		expect(summarizeRunError(null)).toBeNull();
	});

	it("caps a headline at the requested length with an ellipsis", () => {
		const headline = summarizeRunError(
			`Error: ${"word ".repeat(80)}`,
			RUN_ERROR_HEADLINE_LENGTH,
		);
		expect(headline?.length).toBeLessThanOrEqual(RUN_ERROR_HEADLINE_LENGTH);
		expect(headline?.endsWith("…")).toBe(true);
		expect(summarizeRunError("Permission denied", 120)).toBe(
			"Permission denied",
		);
	});
});
