/**
 * Deterministic MRTR input-request resolver — pure-function unit tests.
 * Used by the apps/mcp upstream proxy to answer an upstream's input_required.
 */
import { describe, expect, it } from "vite-plus/test";
import { deterministicElicitationContent } from "./elicitation-fill";

describe("deterministicElicitationContent", () => {
	it("fails closed: a required boolean confirm with no default → false", () => {
		expect(
			deterministicElicitationContent({
				type: "object",
				properties: { confirm: { type: "boolean" } },
				required: ["confirm"],
			}),
		).toEqual({ confirm: false });
	});
});
