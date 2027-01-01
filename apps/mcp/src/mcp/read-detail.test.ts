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

	it("keeps requested pivot count rows without returning the workbook body", () => {
		expect(
			compactReadFields(
				{
					fields: [
						"output",
						"currentRevision.id",
						"currentRevision.revision",
						"currentRevision.content",
						"pivotCountRows",
					],
				},
				"osWorkspaces/outputs/get",
				{ pivotCount: { sheetId: "pivot", row: 2, column: 3 } },
			),
		).toEqual([
			"output",
			"currentRevision.id",
			"currentRevision.revision",
			"pivotCountRows",
		]);
	});
});
