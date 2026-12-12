import { describe, expect, it } from "vite-plus/test";
import { OsOutputContentInputSchema } from "@tedix/api-contract/schemas/os-output-content";

describe("documents never lose content silently", () => {
	it("refuses document fields that would otherwise be stripped", () => {
		expect(
			OsOutputContentInputSchema.safeParse({
				kind: "document",
				blocks: [],
				markdown: "# Hi",
			}).success,
		).toBe(false);
		expect(
			OsOutputContentInputSchema.safeParse({
				kind: "document",
				blocks: [],
				richText: { type: "doc", children: [] },
			}).success,
		).toBe(false);
	});
});
