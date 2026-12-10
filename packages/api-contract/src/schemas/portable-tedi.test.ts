import { describe, expect, it } from "vite-plus/test";
import { PortableTediFactSchema } from "./portable-tedi";

describe("portable tedi page boundary", () => {
	it("strips source tenant and projection IDs from facts", () => {
		const fact = PortableTediFactSchema.parse({
			id: "fact-one",
			organizationId: "source-org",
			tediId: "source-tedi",
			domainId: null,
			content: "A fact",
			factType: "fact",
			confidence: 0.8,
			embeddingId: "source-projection",
			accessCount: 0,
			usageCount: 0,
		});
		expect(fact).not.toHaveProperty("organizationId");
		expect(fact).not.toHaveProperty("tediId");
		expect(fact).not.toHaveProperty("embeddingId");
	});
});
