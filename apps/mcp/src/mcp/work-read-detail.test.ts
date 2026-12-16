import { describe, expect, it } from "vite-plus/test";
import type { AppTool } from "./server-context";
import { withWorkReadDetail, workReadFields } from "./work-read-detail";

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

describe("withWorkReadDetail", () => {
	it("describes exactly the detail values its enum accepts", () => {
		const tool = {
			id: "t",
			toolId: "get_work_item",
			title: "t",
			description: null,
			toolTypeId: "rpc",
			inputSchema: { type: "object", properties: {} },
			outputSchema: null,
			config: { endpoint: "workItems/getById", transport: "rpc" },
			icons: null,
			executionTaskSupport: null,
			annotations: null,
		} as unknown as AppTool;
		const detail = withWorkReadDetail(tool).inputSchema.properties.detail as {
			enum: (string | null)[];
			description: string;
		};
		for (const value of detail.enum.filter((v) => v !== null))
			expect(detail.description).toContain(`"${value}"`);
		expect(detail.description).not.toContain("unrecognized");
	});
});
