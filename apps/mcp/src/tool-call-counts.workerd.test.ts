/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { expect, it } from "vite-plus/test";

it("enforces counter route methods without changing the count", async () => {
	const binding = env.MCP_SUBSCRIPTIONS;
	const stub = binding.get(binding.newUniqueId());
	const incrementUrl = "https://tool-counts.internal/tool-counts/increment";
	const reportUrl = "https://tool-counts.internal/tool-counts/report";

	const increment = await stub.fetch(incrementUrl, {
		method: "POST",
		body: JSON.stringify({ toolName: "some_tool" }),
	});
	expect(increment.status).toBe(200);

	const rejectedIncrement = await stub.fetch(incrementUrl);
	expect(rejectedIncrement.status).toBe(405);
	expect(rejectedIncrement.headers.get("Allow")).toBe("POST");

	const rejectedReport = await stub.fetch(reportUrl, { method: "POST" });
	expect(rejectedReport.status).toBe(405);
	expect(rejectedReport.headers.get("Allow")).toBe("GET");

	const report = await stub.fetch(reportUrl);
	expect(report.status).toBe(200);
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
