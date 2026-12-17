import { expect, it } from "vite-plus/test";
import { missingDecisionFaceFacts } from "./decision-card-face-facts";

const face = {
	title: "Review the batch?",
	body: "The batch contains 13 items.",
	context: "The review is due.",
	recommendation: "Review the batch.",
};

it("reports a missing approval cost when the amount is only part of a larger number", () => {
	expect(
		missingDecisionFaceFacts(face, {
			options: [{ intent: "approve", cost: "3 hours" }],
		}),
	).toEqual([{ check: "option_cost", source: "3 hours" }]);
});

it("requires a full waiting-cost amount and accepts comma formatting", () => {
	const decision = { costOfWaiting: "$1000" };
	expect(
		missingDecisionFaceFacts({ ...face, stakes: "$10,000" }, decision),
	).toEqual([{ check: "cost_of_waiting", source: "$1000" }]);
	expect(
		missingDecisionFaceFacts({ ...face, stakes: "$1,000" }, decision),
	).toEqual([]);
});
