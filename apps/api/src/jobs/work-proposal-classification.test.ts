import { expect, it } from "vite-plus/test";
import {
	buildProposalPromptState,
	parseProposalJevAnswer,
} from "./work-proposal-classification-prompt";

it("limits the model context to in-flight Work and bounded proposal text", () => {
	const description = "x".repeat(6001);
	const state = buildProposalPromptState({
		item: {
			title: "Summarize support errors",
			description,
			workKind: "operations",
			riskLevel: "medium",
		},
		contract: { doneLooksLike: "A report the team can open." },
		budget: undefined,
		project: { name: "Support", description: null },
		objective: null,
		comparisons: [
			{ disposition: "completed", title: "Completed Work", description },
			...Array.from({ length: 16 }, (_, index) => ({
				disposition: "accepted" as const,
				title: `Open Work ${index}`,
				description,
			})),
		],
		examples: [],
	});

	expect(state.proposal.description).toHaveLength(6000);
	expect(state.proposal.doneWhen).toBe("A report the team can open.");
	expect(state.inFlight.map(({ title }) => title)).toEqual(
		Array.from({ length: 15 }, (_, index) => `Open Work ${index}`),
	);
	expect(state.inFlight[0]?.description).toHaveLength(400);
});

it("validates Jev's choice and uses the lower confidence signal", () => {
	const answer = {
		type: "choice" as const,
		choice: "hold_overlap",
		confidence: 0.9,
		probabilities: { hold_overlap: 0.6 },
	};
	expect(parseProposalJevAnswer(answer)).toEqual({
		choice: "hold_overlap",
		score: 0.6,
		decider: "Jev",
	});
	expect(parseProposalJevAnswer({ ...answer, probabilities: {} })?.score).toBe(
		0,
	);
	expect(
		parseProposalJevAnswer({ ...answer, choice: "constructor" }),
	).toBeNull();
	expect(parseProposalJevAnswer({ type: "noul", noul: 1 })).toBeNull();
});
