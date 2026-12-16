import { describe, expect, it } from "vite-plus/test";
import { BrowserHostnamePatternSchema } from "@tedix/api-contract/schemas/tedi-browser-policy";

describe("tedi browser hostname policy", () => {
	it("rejects URL-shaped and embedded wildcard patterns", () => {
		expect(
			BrowserHostnamePatternSchema.safeParse("https://example.com").success,
		).toBe(false);
		expect(
			BrowserHostnamePatternSchema.safeParse("api.*.example.com").success,
		).toBe(false);
	});
});
