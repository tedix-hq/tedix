import { describe, expect, it } from "vite-plus/test";
import { assetsBaseUrl } from "./assets-base-url";
import { planCatalogFileBatchOffsets } from "./catalog-sync-files";

describe("planCatalogFileBatchOffsets", () => {
	it("splits the production-sized Claude registry into stable bounded batches", () => {
		const offsets = planCatalogFileBatchOffsets(327, 25);

		expect(offsets).toHaveLength(14);
		expect(offsets).toEqual([
			0, 25, 50, 75, 100, 125, 150, 175, 200, 225, 250, 275, 300, 325,
		]);
	});

	it("runs one explicit batch for an empty file", () => {
		expect(planCatalogFileBatchOffsets(0, 25)).toEqual([0]);
	});

	it("rejects invalid batch plans", () => {
		expect(() => planCatalogFileBatchOffsets(-1, 25)).toThrow(
			"recordCount must be a non-negative safe integer",
		);
		expect(() => planCatalogFileBatchOffsets(10, 0)).toThrow(
			"batchSize must be a positive safe integer",
		);
	});
});

describe("assetsBaseUrl", () => {
	it("returns the configured origin without a trailing slash", () => {
		expect(assetsBaseUrl({ ASSETS_URL: "https://assets.example.com/" })).toBe(
			"https://assets.example.com",
		);
		expect(assetsBaseUrl({ ASSETS_URL: "https://assets.example.com" })).toBe(
			"https://assets.example.com",
		);
	});

	it("fails closed when the origin is unset or blank", () => {
		expect(() => assetsBaseUrl({})).toThrow("ASSETS_URL is not configured");
		expect(() => assetsBaseUrl({ ASSETS_URL: "  " })).toThrow(
			"ASSETS_URL is not configured",
		);
	});
});
