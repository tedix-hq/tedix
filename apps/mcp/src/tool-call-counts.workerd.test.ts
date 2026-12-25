/// <reference types="@cloudflare/vitest-plugin/types" />

import {
	createExecutionContext,
	SELF,
	waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import worker from "./index";
// Keep Vitest's module transformation outside the gateway request deadline.
import "./mcp/app-tool-registration";
import { toolCallCountStub } from "./tool-call-counts";

it("reports 100 unresolved MCP tool calls under one counter", async () => {
	const day = new Date().toISOString().slice(0, 10);
	const contexts: ExecutionContext[] = [];
	for (let index = 0; index < 100; index++) {
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request("https://cancel-fixture.mcp.tedix.dev/mcp", {
				method: "POST",
				headers: {
					Accept: "application/json, text/event-stream",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: index,
					method: "tools/call",
					params: { name: `missing_${index}` },
				}),
			}),
			env as unknown as CloudflareEnv,
			ctx,
		);
		expect(await response.json()).toMatchObject({
			error: { code: -32602 },
		});
		contexts.push(ctx);
	}
	// Each context holds its core store open for a grace period: wait together.
	await Promise.all(contexts.map(waitOnExecutionContext));
	const report = await toolCallCountStub(
		env as unknown as CloudflareEnv,
		day,
	).fetch("https://counter/tool-counts/report");
	expect(await report.json()).toMatchObject({
		counterCount: 1,
		rows: [{ toolName: "(unknown)", calls: 100 }],
	});
});

it("enforces counter route methods without changing the count", async () => {
	const binding = env.MCP_SUBSCRIPTIONS;
	const stub = binding.get(binding.newUniqueId());
	const incrementUrl = "https://tool-counts.internal/tool-counts/increment";
	const reportUrl = "https://tool-counts.internal/tool-counts/report";

	await stub.fetch(incrementUrl, {
		method: "POST",
		body: JSON.stringify({ toolName: "some_tool" }),
	});

	const rejectedIncrement = await stub.fetch(incrementUrl);
	expect(rejectedIncrement.status).toBe(405);

	const rejectedReport = await stub.fetch(reportUrl, { method: "POST" });
	expect(rejectedReport.status).toBe(405);

	const report = await stub.fetch(reportUrl);
	expect(await report.json()).toMatchObject({
		rows: [{ toolName: "some_tool", calls: 1 }],
	});
});

it("refuses public reads of installation-wide counts", async () => {
	const response = await SELF.fetch(
		"https://pilot.mcp.tedix.dev/__internal/tool-counts",
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Service-Binding": "true",
			},
			body: JSON.stringify({ day: "2026-01-01" }),
		},
	);
	expect(response.status).toBe(403);
});
