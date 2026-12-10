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
					apiUrl: "https://api.example.test/",
					fetch: async () =>
						Response.json({ slug: "acme", name: "Acme", gatewayUrl }),
				}),
			).rejects.toThrow("invalid workspace record");
		}
	});
});
