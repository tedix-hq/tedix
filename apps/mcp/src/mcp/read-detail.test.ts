import { describe, expect, it } from "vite-plus/test";
import { compactReadFields } from "./read-detail";

describe("compactReadFields", () => {
	const projection = { fields: ["workItem.id"] };

	it("keeps the comment page and pagination fields in compact Work reads", () => {
		expect(
			compactReadFields(projection, "workItems/getById", { view: "comments" }),
		).toEqual(
			expect.arrayContaining([
				"comments",
				"commentCount",
				"commentsNextCursor",
			]),
		);
	});

	it("omits comments from the default compact Work read", () => {
		expect(
			compactReadFields(projection, "workItems/getById", {}),
		).not.toContain("comments");
	});
});
