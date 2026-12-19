import { describe, expect, it } from "vite-plus/test";
import { calculateCatalogQuality } from "./catalog-quality";

describe("calculateCatalogQuality", () => {
	it("holds an otherwise complete app without a slug for review", () => {
		const quality = calculateCatalogQuality({
			name: "Example",
			slug: null,
			description:
				"Example keeps project notes, tasks and shared files in one place so a team can find what changed and who owns the next step.",
			category: "productivity",
			developer: "Example Inc.",
			website: "https://example.com",
			logoUrl: "https://example.com/logo.png",
			connectorType: "MCP",
			mcpToolCount: 3,
			healthStatus: "healthy",
			lastSyncedAt: new Date().toISOString(),
		});

		expect(quality.score).toBeGreaterThanOrEqual(50);
		expect(quality.status).toBe("needs_review");
	});
});
