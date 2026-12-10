import { describe, expect, test } from "bun:test";
import { homeToolFindings } from "./lint-tool-class";

const bounded = {
	"com.tedix/policy": {
		riskTier: "bounded_write",
		blastRadius: "single_resource",
	},
};

describe("lint-tool-class", () => {
	test("a non-read Home tool needs a risk tier", () => {
		const read = { toolId: "read_x", annotations: { readOnlyHint: true } };
		const write = { toolId: "write_x", annotations: { readOnlyHint: false } };
		expect(homeToolFindings([read, { ...write, meta: bounded }])).toEqual([]);
		expect(homeToolFindings([write])[0]).toContain(
			"Home tool write_x has no risk tier",
		);
	});
});
