import { describe, expect, it } from "vite-plus/test";
import { describeVersionChanges } from "./version-changes";

const doc = (...texts: string[]) =>
	({
		kind: "document",
		blocks: texts.map((text) => ({ type: "paragraph", text })),
	}) as never;

describe("describeVersionChanges", () => {
	it("marks what restoring adds back and removes", () => {
		const result = describeVersionChanges(
			doc("a", "new", "c"),
			doc("a", "old", "c"),
		);
		expect(result).toMatchObject({ kind: "lines", added: 1, removed: 1 });
		if (result.kind !== "lines") throw new Error("expected lines");
		expect(result.lines.map((l) => [l.kind, l.text])).toEqual([
			["same", "a"],
			["removed", "new"],
			["added", "old"],
			["same", "c"],
		]);
	});

	it("reports no difference and summarises sheets in words", () => {
		expect(describeVersionChanges(doc("a"), doc("a"))).toEqual({
			kind: "none",
		});
		const sheet = (rows: unknown[][]) =>
			({ kind: "sheet", columns: ["A"], rows }) as never;
		expect(describeVersionChanges(sheet([[1], [2]]), sheet([[1]]))).toEqual({
			kind: "summary",
			sentences: ["This version has 1 row; the current version has 2."],
		});
	});
});
