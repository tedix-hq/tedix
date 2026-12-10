import { describe, expect, it } from "vite-plus/test";
import {
	getMcpScanWorkflowListTruncation,
	isScanInventoryAuthoritative,
	isScanListAuthoritative,
	summarizeMcpListErrors,
} from "./mcp-scan-diagnostics";

describe("MCP scan diagnostics", () => {
	it("summarizes and redacts list method diagnostics before persistence", () => {
		const summary = summarizeMcpListErrors({
			tools:
				'HTTP 404: Not Found - {"message":"Session not found: 25242817-8fb1-4c5d-8e1c-86af78b07965"}',
			resources: "RPC error -32600: Invalid Request",
		});

		expect(summary).toBe(
			"MCP list method errors: tools: HTTP 404: Not Found (Session not found: session-id); resources: RPC error -32600: Invalid Request",
		);
		expect(summary).not.toContain("25242817-8fb1-4c5d-8e1c-86af78b07965");
	});
});

describe("scan inventory authority", () => {
	// An auth-gated scan returns an empty tools list instead of an error; the
	// catalog sync would read that as "upstream removed everything" and wipe the
	// tool schemas of the global catalog app for every org.
	it("refuses to treat an auth-gated scan as authoritative", () => {
		expect(isScanInventoryAuthoritative("requires_auth")).toBe(false);
		expect(isScanInventoryAuthoritative("healthy")).toBe(true);
		expect(
			isScanListAuthoritative("requires_auth", "resources", {
				tools: false,
				resources: false,
				resourceTemplates: false,
				prompts: false,
			}),
		).toBe(false);
	});

	it("marks over-limit lists incomplete independently and preserves authority for others", () => {
		const truncated = getMcpScanWorkflowListTruncation({
			tools: 201,
			resources: 200,
			resourceTemplates: 101,
			prompts: 100,
			skills: 101,
		});

		expect(truncated).toEqual({
			tools: true,
			resources: false,
			resourceTemplates: true,
			prompts: false,
			skills: true,
		});
		expect(isScanListAuthoritative("degraded", "tools", truncated)).toBe(false);
		expect(isScanListAuthoritative("degraded", "resources", truncated)).toBe(
			true,
		);
		expect(
			isScanListAuthoritative("degraded", "resourceTemplates", truncated),
		).toBe(false);
		expect(isScanListAuthoritative("degraded", "prompts", truncated)).toBe(
			true,
		);
	});
});
