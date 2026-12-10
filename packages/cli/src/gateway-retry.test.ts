import { describe, expect, test } from "bun:test";
import { McpToolError } from "@tedix/mcp-shared/tool-result";
import {
	resendPreDispatchToolRefusals,
	retryRateLimitedPosts,
} from "./gateway-retry";

const unavailable = (error: string, retryAfter?: string) =>
	Response.json(
		{ error, message: "Retry shortly." },
		{
			status: 503,
			headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
		},
	);

function harness(responses: Response[], now = Date.now) {
	const sent: RequestInit[] = [];
	const waits: number[] = [];
	const fetchFn = async (_input: unknown, init?: RequestInit) => {
		sent.push(init ?? {});
		return responses.shift() ?? new Response("{}", { status: 200 });
	};
	const wrapped = retryRateLimitedPosts(fetchFn as typeof fetch, {
		sleep: async (ms, signal) => {
			signal?.throwIfAborted();
			waits.push(ms);
		},
		random: () => 0.5,
		now,
		cooldown: null,
	});
	return { wrapped, sent, waits };
}

const post = { method: "POST", body: '{"jsonrpc":"2.0"}' };

describe("retryRateLimitedPosts", () => {
	test("does not resend other failures or a 503 without a usable Retry-After", async () => {
		for (const response of [
			unavailable("tool_backend_unavailable", "5"),
			unavailable("human_mcp_grant_unavailable"),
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
			const expectedStatus = response.status;
			const { wrapped, sent } = harness([response]);
			expect((await wrapped("https://gateway.example/mcp", post)).status).toBe(
				expectedStatus,
			);
			expect(sent).toHaveLength(1);
		}
	});
});

describe.each([
	["autonomous_policy_unavailable", "Autonomous action policy is unavailable"],
	["attempt_authorization_unavailable", "Attempt authorization is unavailable"],
])("resendPreDispatchToolRefusals: %s", (code, message) => {
	const deps = (waits: number[]) => ({
		sleep: async (ms: number) => {
			waits.push(ms);
		},
		random: () => 0.5,
		now: () => 0,
	});

	test("never resends an untyped tool error or one that may have run", async () => {
		for (const error of [
			new McpToolError(message, undefined),
			new McpToolError("busy", {
				code,
				details: { retryAfterSeconds: 5 },
			}),
			new McpToolError("busy", {
				code,
				details: { executed: true, retryAfterSeconds: 5 },
			}),
			new McpToolError("busy", {
				code: "some_other_failure",
				details: { executed: false, retryAfterSeconds: 5 },
			}),
		]) {
			let calls = 0;
			await expect(
				resendPreDispatchToolRefusals(async () => {
					calls++;
					throw error;
				}, deps([])),
			).rejects.toBe(error);
			expect(calls).toBe(1);
		}
	});
});
