import { expect, it } from "vite-plus/test";
import { classifyReviewFindings } from "./review-findings";

it("accepts review tags and references with optional brackets and spacing", () => {
	const prior = { id: "F2", text: "Already reported", round: 1 };
	expect(
		classifyReviewFindings(
			[
				"[ f2 ] – Still happening",
				"preexisting : Known problem",
				"F2000 details",
			],
			[prior],
			2,
		),
	).toEqual({
		fresh: [{ id: "F4", text: "F2000 details", round: 2 }],
		preExisting: [
			{ id: "F3", text: "Known problem", round: 2, preExisting: true },
		],
		stillOpen: [prior],
	});
});

it("keeps long untagged and non-reference findings as ordinary text", () => {
	const whitespace = " ".repeat(100_000);
	expect(
		classifyReviewFindings(
			[`${whitespace}Preflight failed`, `F1${whitespace}]Follow-up`],
			[],
			1,
			"Unrelated evidence",
		),
	).toEqual({
		fresh: [
			{ id: "F1", text: "Preflight failed", round: 1 },
			{ id: "F2", text: "]Follow-up", round: 1 },
		],
		preExisting: [],
		stillOpen: [],
	});
});
