import { describe, expect, it } from "vite-plus/test";
import { namespaceGovernanceFor } from "./namespace-governance";

describe("MCP namespace governance", () => {
	it("reports distinct collision policies for reserved and tenant namespaces", () => {
		expect(namespaceGovernanceFor("discover").collisionPolicy).toBe(
			"reserved_wins",
		);
		expect(namespaceGovernanceFor("firecrawl").collisionPolicy).toBe(
			"reject_duplicate",
		);
	});
});
