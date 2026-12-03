/// <reference types="@cloudflare/vitest-plugin/types" />

import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";

describe("real MCP Worker to API service binding", () => {
	it("turns an upstream discovery failure into a retryable public response", async () => {
		const service = (env as unknown as CloudflareEnv).API_SERVICE;
		const fixture = await service.fetch("https://api/fixture-health");
		expect(fixture.status).toBe(200);
		expect(await fixture.json()).toEqual({ fixture: "api-service" });

		const response = await SELF.fetch(
			"https://pilot.mcp.tedix.dev/.well-known/openai-apps-challenge",
		);
		expect(response.status).toBe(503);
		expect(response.headers.get("Retry-After")).toBeTruthy();
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await response.json()).toMatchObject({
			error: "Upstream unavailable",
		});
	});

	it("aborts an in-flight handler subrequest when the client disconnects before SSE starts", async () => {
		const service = (env as unknown as CloudflareEnv).API_SERVICE;
		const runId = "before-first-notification";
		const disconnect = new AbortController();
		const call = SELF.fetch("https://cancel-fixture.mcp.tedix.dev/mcp", {
			method: "POST",
			headers: {
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": "tools/call",
				"Mcp-Name": "read_slow_upstream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "read_slow_upstream",
					arguments: { runId },
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
			signal: disconnect.signal,
		}).catch((error: unknown) => error);

		await expect
			.poll(
				async () => {
					const probe = await service.fetch(
						`https://api/fixture-hang-state?runId=${runId}`,
					);
					return (await probe.json()) as {
						started: boolean;
						aborted: boolean;
					};
				},
				{ timeout: 5_000 },
			)
			.toEqual({ started: true, aborted: false });

		disconnect.abort();
		await call;

		await expect
			.poll(async () => {
				const probe = await service.fetch(
					`https://api/fixture-hang-state?runId=${runId}`,
				);
				return (await probe.json()) as { started: boolean; aborted: boolean };
			})
			.toEqual({ started: true, aborted: true });
	});
});
