import { expect, it } from "vite-plus/test";
import { normalizePageToolDescriptors } from "./page-tools";

it("limits page tool schemas by their serialized UTF-8 size", () => {
	const atLimit = {
		name: "at_limit",
		description: "A tool at the schema size limit",
		// The object counts for 34 bytes before the description text.
		inputSchema: { type: "object", description: "界".repeat(1_322) },
	};
	const oversized = {
		...atLimit,
		name: "oversized",
		inputSchema: { type: "object", description: "界".repeat(1_500) },
	};

	const descriptors = normalizePageToolDescriptors([oversized, atLimit]);
	expect(descriptors.map(({ name }) => name)).toEqual(["at_limit"]);
});
