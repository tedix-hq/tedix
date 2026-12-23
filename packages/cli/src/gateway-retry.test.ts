import { expect, mock, test } from "bun:test";
import { McpToolError } from "@tedix/mcp-shared/tool-result";
import {
	resendPreDispatchToolRefusals,
	retryRateLimitedPosts,
} from "./gateway-retry";

const unavailable = (error: string, retryAfter?: string) =>
	Response.json(
		{ error },
		{
			status: 503,
			headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
		},
	);

test("does not resend a POST on other failures or a 503 without Retry-After", async () => {
	const post = { method: "POST", body: '{"jsonrpc":"2.0"}' };
	for (const response of [
		unavailable("tool_backend_unavailable", "5"),
		unavailable("mcp_catalog_busy"),
		unavailable("mcp_catalog_busy_suffix", "1"),
		Response.json(
			{ error: "mcp_catalog_busy" },
			{ status: 403, headers: { "Retry-After": "1" } },
		),
		new Response("unavailable", {
			status: 503,
			headers: { "Retry-After": "5" },
		}),
	]) {
		const send = mock(async () => response);
		const wrapped = retryRateLimitedPosts(send, {
			sleep: async () => {},
			cooldown: null,
		});
		expect((await wrapped("https://gateway.example/mcp", post)).status).toBe(
			response.status,
		);
		expect(send).toHaveBeenCalledTimes(1);
	}
});

test("never resends an untyped tool error or one that may have run", async () => {
	for (const error of [
		new McpToolError("Attempt authorization is unavailable", undefined),
		new McpToolError("busy", {
			code: "attempt_authorization_unavailable",
			details: { retryAfterSeconds: 5 },
		}),
		new McpToolError("busy", {
			code: "autonomous_policy_unavailable",
			details: { executed: true, retryAfterSeconds: 5 },
		}),
		new McpToolError("busy", {
			code: "some_other_failure",
			details: { executed: false, retryAfterSeconds: 5 },
		}),
	]) {
		const call = mock(async () => {
			throw error;
		});
		await expect(
			resendPreDispatchToolRefusals(call, { sleep: async () => {} }),
		).rejects.toBe(error);
		expect(call).toHaveBeenCalledTimes(1);
	}
});
