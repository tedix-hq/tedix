import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { googleProviderFailure } from "./google-provider-error";
import { resetUpstreamEraCache } from "./upstream-era-cache";
import { callUpstreamMcpTool } from "./upstream-mcp-client";

describe("Google provider failure mapping", () => {
	afterEach(resetUpstreamEraCache);

	it("exposes only allowlisted WWW-Authenticate reasons", () => {
		const fromHeader = googleProviderFailure(
			{ status: 401, message: "secret token leak" },
			true,
			{
				wwwAuthenticate:
					'Bearer realm="https://accounts.google.com/", error="invalid_token", error_description="private token detail"',
			},
		);
		expect(fromHeader).toMatchObject({
			providerStatus: 401,
			providerReason: "invalid_token",
		});
		expect(JSON.stringify(fromHeader)).not.toMatch(
			/secret|private token detail|realm/,
		);

		const unallowlisted = googleProviderFailure({ status: 401 }, true, {
			wwwAuthenticate: 'Bearer error="private_custom_reason"',
		});
		expect(unallowlisted.providerReason).toBeUndefined();
		expect(JSON.stringify(unallowlisted)).not.toContain(
			"private_custom_reason",
		);
	});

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
									details: [{ reason: "RATE_LIMIT_EXCEEDED" }],
									message: "secret body",
								},
							}),
						},
					],
				},
			}),
		);
		const result = await callUpstreamMcpTool({
			url: "https://gmailmcp.googleapis.com/mcp/v1",
			fetcher,
			headers: {},
			toolName: "create_draft",
			args: {},
			modernOnly: true,
			readOnly: false,
			signal: new AbortController().signal,
			timeoutMs: 10000,
		});
		expect(result).toMatchObject({
			ok: false,
			providerStatus: 429,
			providerCode: "RESOURCE_EXHAUSTED",
			providerReason: "RATE_LIMIT_EXCEEDED",
			providerStage: "call",
			retrySafe: false,
		});
		expect(JSON.stringify(result)).not.toContain("secret body");
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
});
