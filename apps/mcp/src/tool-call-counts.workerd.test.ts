/// <reference types="@cloudflare/vitest-plugin/types" />

import { SELF } from "cloudflare:test";
import { expect, it } from "vite-plus/test";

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
