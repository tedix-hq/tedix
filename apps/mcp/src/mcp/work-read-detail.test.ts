import { describe, expect, it } from "vite-plus/test";
import { workReadFields } from "./work-read-detail";

describe("workReadFields", () => {
	const projection = { fields: ["workItem.id"] };

	it("keeps the comment page and pagination fields in compact Work reads", () => {
		expect(
			workReadFields(projection, "workItems/getById", { view: "comments" }),
		).toEqual(
			expect.arrayContaining([
				"comments",
				"commentCount",
				"commentsNextCursor",
			]),
		);
	});

	it("omits comments from the default compact Work read", () => {
		expect(workReadFields(projection, "workItems/getById", {})).not.toContain(
			"comments",
		);
	});
});
