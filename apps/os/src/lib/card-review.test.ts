import { expect, it } from "vite-plus/test";
import { rowWrite } from "@tedix/api-contract/utils/card-review-sheet";

it("writes one rectangle that keeps cells between the written columns", () => {
	const body = {
		columns: ["A", "Useful?", "Note", "Reason"],
		rows: [["a", null, "keep me", null]],
	};
	expect(rowWrite(body, 0, { Reason: "r", "Useful?": "yes" })).toEqual({
		startColumn: 1,
		cells: [["yes", "keep me", "r"]],
	});
	expect(() => rowWrite(body, 0, { Missing: "x" })).toThrow();
});
