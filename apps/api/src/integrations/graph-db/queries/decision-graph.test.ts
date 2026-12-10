import { describe, expect, it } from "vite-plus/test";
import { decisionGraphRelationshipType } from "./decision-graph";

describe("decision graph Cypher", () => {
	it("maps only allowlisted edge kinds to relationship types", () => {
		expect(decisionGraphRelationshipType("blocks")).toBe("DG_BLOCKS");
		expect(decisionGraphRelationshipType("same_as")).toBe("DG_SAME_AS");
		expect(() =>
			decisionGraphRelationshipType("x]->() DETACH DELETE n //" as never),
		).toThrow("Unknown decision graph edge kind");
	});
});
