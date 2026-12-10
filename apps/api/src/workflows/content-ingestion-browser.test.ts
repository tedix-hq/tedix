import { describe, expect, it } from "vite-plus/test";
import { isKitesurfIngestionEligible } from "./content-ingestion-browser";

describe("content ingestion browser canary", () => {
	it("limits Kitesurf to explicitly opted-in public external sources", () => {
		const eligible = {
			appVisibility: "public" as const,
			sourceType: "webpage",
			config: { browserEngine: "kitesurf" },
			url: "https://example.com/docs",
		};
		expect(isKitesurfIngestionEligible(eligible)).toBe(true);
		expect(
			isKitesurfIngestionEligible({ ...eligible, appVisibility: "private" }),
		).toBe(false);
		expect(
			isKitesurfIngestionEligible({ ...eligible, url: "http://127.0.0.1" }),
		).toBe(false);
	});
});
