import { expect, test } from "bun:test";
import { homeToolFindings } from "./lint-tool-class";

test("the linter flags a Home write without a risk tier", () => {
	const write = { toolId: "write_x", annotations: { readOnlyHint: false } };
	expect(homeToolFindings([write])).toHaveLength(1);
});
