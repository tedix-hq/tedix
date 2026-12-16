import { describe, expect, it } from "vite-plus/test";
import { attributionLabel } from "@/lib/capability-attribution";

describe("attributionLabel", () => {
	it("names the tedi when it is on the roster", () => {
		expect(
			attributionLabel({ type: "tedi", actorId: "t-1" }, { "t-1": "Ada" }),
		).toBe("Attached by Ada");
	});

	it("uses a plain phrase, never the raw type or id", () => {
		expect(
			attributionLabel({ type: "external_agent", actorId: "3f2a9c" }, {}),
		).toBe("Attached by an external agent");
		expect(attributionLabel({ type: "tedi", actorId: "t-2" }, {})).toBe(
			"Attached by a tedi",
		);
	});
});
