import { expect, it } from "vite-plus/test";
import { checkDecisionCardCopy } from "./decision-card-copy-validation";

it("allows a short shared subject when the reason adds a distinct fact", () => {
	expect(
		checkDecisionCardCopy({
			title: "Renew the Atlas plan?",
			body: "Coverage continues through winter.",
			recommendation: "Yes — the Atlas plan expires.",
		}),
	).toEqual([]);
});

it.each([
	["Send the quote because the price expires.", false],
	["Send the quote because coverage continues through winter.", true],
	["Send the quote \t—  the price expires.", false],
	["Send the quote.", true],
])(
	"checks the reason for the offered action: %s",
	(recommendation, overlap) => {
		expect(
			checkDecisionCardCopy({
				title: "Send the quote?",
				body: "Coverage continues through winter.",
				recommendation,
			}).includes("overlap"),
		).toBe(overlap);
	},
);

it.each([
	["The deadline is Friday。 The editor is away？！", false],
	["The deadline is Friday?!", true],
	["The deadline is Friday. ?", true],
	["The deadline is Friday. The editor is away", true],
])("checks complete story sentences: %s", (story, invalid) => {
	const issues = checkDecisionCardCopy({
		title: "Send the quote?",
		body: "Coverage continues through winter.",
		recommendation: "Wait for signed terms.",
		story,
		whyMe: "Only you can approve it.",
	});
	expect(issues.includes("story")).toBe(invalid);
});

it("rejects a body that restates the question in a different order", () => {
	expect(
		checkDecisionCardCopy({
			title: "Send the renewal quote to Morgan?",
			body: "Send Morgan the renewal quote first.",
			recommendation: "Wait for signed terms.",
		}),
	).toContain("overlap");
});
