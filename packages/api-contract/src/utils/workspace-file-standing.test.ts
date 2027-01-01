import { expect, test } from "vite-plus/test";
import { workspaceFileStanding } from "./workspace-file-standing";

const file = (title: string, text: string, revision = 1) => ({
	outputId: title,
	revisionId: `${title}:${revision}`,
	title,
	revision,
	text,
});

test("separate uploads use stated precedence, while a normal revision keeps its version", () => {
	const old = file(
		"Before.txt",
		"Source series: Prices\nValid through: 2026-12-31",
	);
	const current = file(
		"After.txt",
		"Source series: Prices\nEffective from: 2027-01-01\nReplaces: Before.txt",
	);
	const conflict = file(
		"Discount.txt",
		"Source series: Discounts\nDiscount is 20%",
	);
	const ordinary = file("Notes.txt", "Updated delivery notes", 2);
	const [before, after, undated] = workspaceFileStanding(
		[old, current, conflict, ordinary],
		"2027-01-01",
	);
	expect(before).toMatchObject({
		status: "replaced",
		replacement: { outputId: current.outputId, revisionId: current.revisionId },
		evidence: expect.arrayContaining([
			expect.objectContaining({
				revisionId: old.revisionId,
				quote: "Valid through: 2026-12-31",
			}),
			expect.objectContaining({
				revisionId: current.revisionId,
				quote: "Replaces: Before.txt",
			}),
		]),
	});
	expect(after?.status).toBe("current");
	expect(undated?.status).toBe("unclear");
	expect(workspaceFileStanding([ordinary], "2027-01-01")).toEqual([]);
});

test("competing undated copies, duplicate names and contradictory dates do not pick a winner", () => {
	const candidates = [
		file("Dated.txt", "Source series: Prices\nEffective from: 2026-01-01"),
		file("Undated.txt", "Source series: Prices"),
		file("Same.txt", "Valid through: 2026-12-31"),
		file("Same.txt", "Another copy"),
		file("Claim.txt", "Effective from: 2027-01-01\nReplaces: Same.txt"),
		file("Old.txt", "Valid through: 2028-01-01"),
		file("New.txt", "Effective from: 2027-01-01\nReplaces: Old.txt"),
	];
	expect(
		workspaceFileStanding(candidates, "2027-01-01").map((file) => file.status),
	).toEqual(["unclear", "unclear", "expired", "unclear", "unclear", "unclear"]);
});
