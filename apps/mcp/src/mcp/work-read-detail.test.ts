import { describe, expect, it } from "vite-plus/test";
import { workReadFields } from "./work-read-detail";

describe("workReadFields", () => {
	const projection = { fields: ["workItem.id"] };

	it("keeps comments for the comments view of a Work Item read", () => {
		expect(
			workReadFields(projection, "workItems/getById", { view: "comments" }),
		).toEqual([
			"workItem.id",
			"comments",
			"commentCount",
			"commentsNextCursor",
		]);
	});

	it("leaves other reads compact", () => {
		expect(workReadFields(projection, "workItems/getById", {})).toBe(
			projection.fields,
		);
		expect(
			workReadFields(projection, "workItems/list", { view: "comments" }),
		).toBe(projection.fields);
	});
});
