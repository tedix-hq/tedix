import { describe, expect, test } from "bun:test";
import {
	fileWriteAppliesAtOnce,
	ownOutputEditAppliesAtOnce,
} from "./auto-approval";

describe("file writes that apply at once", () => {
	test("creating an output applies immediately, but Work and app writes wait", () => {
		expect(fileWriteAppliesAtOnce("outputs", "create", [{}])).toBe(true);
		expect(fileWriteAppliesAtOnce("work", "create", [{}])).toBe(false);
		expect(fileWriteAppliesAtOnce("apps", "editFile", [{}])).toBe(false);
		expect(fileWriteAppliesAtOnce("apps", "create", [{}])).toBe(false);
	});

	test("only non-destructive revisions bypass approval among these output changes", () => {
		expect(fileWriteAppliesAtOnce("outputs", "revise", [{}])).toBe(true);
		expect(fileWriteAppliesAtOnce("outputs", "delete", [{}])).toBe(false);
		expect(fileWriteAppliesAtOnce("outputs", "share", [{}])).toBe(false);
		expect(
			fileWriteAppliesAtOnce("outputs", "revise", [{}], { destructive: true }),
		).toBe(false);
	});

	test("deleting a file or folder for good asks, while filing and pinning apply", () => {
		for (const method of ["delete", "deleteFolder"])
			expect(fileWriteAppliesAtOnce("outputs", method, [{}])).toBe(false);
		for (const method of ["setFolder", "pin"])
			expect(fileWriteAppliesAtOnce("outputs", method, [{}])).toBe(true);
	});

	test("archiving a folder asks even in Auto mode", () => {
		expect(
			fileWriteAppliesAtOnce("outputs", "archive", [
				{ folder: { path: "Reports", expectedCount: 2 } },
			]),
		).toBe(false);
		expect(
			fileWriteAppliesAtOnce("outputs", "archive", [{ outputId: "file" }]),
		).toBe(true);
	});

	test("a deletion requires approval even after an insertion", () => {
		const insert = { op: "insert", index: 0 };
		expect(
			fileWriteAppliesAtOnce("documents", "edit", [{ ops: [insert] }]),
		).toBe(true);
		expect(
			fileWriteAppliesAtOnce("documents", "edit", [
				{ ops: [insert, { op: "delete", index: 2 }] },
			]),
		).toBe(false);
		expect(
			fileWriteAppliesAtOnce("presentations", "edit", [
				{ ops: [{ op: "delete", index: 0 }] },
			]),
		).toBe(false);
	});
});

describe("own output edits in Auto mode", () => {
	const mine = new Set(["out-mine"]);
	const created = (id: string) => mine.has(id);
	const removal = (outputId: string) => [
		{ outputId, ops: [{ op: "delete", index: 1 }] },
	];

	test("removing a block from an output created here applies at once", () => {
		expect(
			ownOutputEditAppliesAtOnce(
				"documents",
				"edit",
				removal("out-mine"),
				created,
			),
		).toBe(true);
	});

	test("older outputs, deleting the output and destructive calls still ask", () => {
		expect(
			ownOutputEditAppliesAtOnce(
				"documents",
				"edit",
				removal("out-theirs"),
				created,
			),
		).toBe(false);
		expect(
			ownOutputEditAppliesAtOnce(
				"outputs",
				"delete",
				removal("out-mine"),
				created,
			),
		).toBe(false);
		expect(
			ownOutputEditAppliesAtOnce(
				"documents",
				"edit",
				removal("out-mine"),
				created,
				{ destructive: true },
			),
		).toBe(false);
	});
});
