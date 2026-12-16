import { describe, expect, it, afterEach, vi } from "vite-plus/test";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { googleProviderFailure } from "./google-provider-error";
import { resetUpstreamEraCache } from "./upstream-era-cache";
import { callUpstreamMcpTool } from "./upstream-mcp-client";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
	resetUpstreamEraCache();
});

describe("Google provider failure mapping", () => {
	it("extracts allowlisted WWW-Authenticate and ErrorInfo reasons without leaking details", () => {
		const fromHeader = googleProviderFailure(
			{ status: 401, message: "secret token leak" },
			true,
			{
				stage: "call",
				wwwAuthenticate:
					'Bearer realm="https://accounts.google.com/", error="invalid_token", error_description="private token detail"',
			},
		);
		expect(fromHeader).toMatchObject({
			providerStatus: 401,
			providerReason: "invalid_token",
			providerStage: "call",
		});
		expect(fromHeader.error).toContain("reason: invalid_token");
		expect(fromHeader.error).toContain("stage: call");
		expect(fromHeader.error).not.toMatch(/secret|private token detail|realm/);

		const unallowlisted = googleProviderFailure({ status: 401 }, true, {
			wwwAuthenticate: 'Bearer error="private_custom_reason"',
		});
		expect(unallowlisted.providerReason).toBeUndefined();
		expect(unallowlisted.error).not.toContain("private_custom_reason");

		const fromDetails = googleProviderFailure(
			{
				error: {
					code: 403,
					status: "PERMISSION_DENIED",
					message: "private email body",
					details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
				},
			},
			true,
			{ stage: "call" },
		);
		expect(fromDetails).toMatchObject({
			providerStatus: 403,
			providerCode: "PERMISSION_DENIED",
			providerReason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
			providerStage: "call",
		});
		expect(fromDetails.error).not.toContain("private email body");
	});
});

function call(
	fetcher: typeof fetch,
	readOnly = true,
	toolName = "search_threads",
	signal = new AbortController().signal,
) {
	return callUpstreamMcpTool({
		url: "https://gmailmcp.googleapis.com/mcp/v1",
		fetcher,
		headers: {},
		toolName,
		args: {},
		modernOnly: true,
		readOnly,
		signal,
		timeoutMs: 10000,
	});
}

describe("Google read retry", () => {
	it("maps structured tool errors and keeps writes single-shot", async () => {
		const fetcher = vi.fn(async (_input, init) =>
			Response.json({
				jsonrpc: "2.0",
				id: JSON.parse(String(init?.body)).id,
				result: {
					resultType: "complete",
					isError: true,
					content: [
						{
							type: "text",
							text: JSON.stringify({
								error: {
									code: 429,
									status: "RESOURCE_EXHAUSTED",
									message: "secret body",
								},
							}),
						},
					],
				},
			}),
		);
		const result = await call(fetcher, false, "create_draft");
		expect(result).toMatchObject({
			ok: false,
			providerStatus: 429,
			providerCode: "RESOURCE_EXHAUSTED",
			retrySafe: false,
		});
		expect(JSON.stringify(result)).not.toContain("secret body");
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
});
