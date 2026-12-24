import { describe, expect, test } from "bun:test";
import { resolvePublicCliWorkspace } from "./workspace-resolver";

describe("public CLI workspace resolver", () => {
	test("rejects unsafe or malformed gateway records", async () => {
		for (const gatewayUrl of [
			"http://evil.example/mcp",
			"https://acme.example/not-mcp",
		]) {
			await expect(
				resolvePublicCliWorkspace({
					slug: "acme",
					fetch: async () =>
						Response.json({ slug: "acme", name: "Acme", gatewayUrl }),
				}),
			).rejects.toThrow("invalid workspace record");
		}
	});

	test("maps a non-JSON 200 body to the invalid record error", async () => {
		await expect(
			resolvePublicCliWorkspace({
				slug: "acme",
				fetch: async () => new Response("<html>gateway</html>"),
			}),
		).rejects.toThrow("invalid workspace record");
	});

	test("times out and retries a body that never ends", async () => {
		let calls = 0;
		await expect(
			resolvePublicCliWorkspace({
				slug: "acme",
				maxAttempts: 2,
				attemptTimeoutMs: 50,
				sleep: async () => {},
				fetch: async () => {
					calls++;
					return new Response(new ReadableStream());
				},
			}),
		).rejects.toThrow("timed out");
		expect(calls).toBe(2);
	});
});
