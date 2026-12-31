import { expect, it } from "bun:test";
import {
	conversationWorkReport,
	visibleWorkReport,
} from "./conversation-work-report";
import { withoutWorkFigures } from "@tedix/api-contract/utils/work-billing-notes";

const task = "Plan a picnic with a $50 budget.";
const picnic =
	"The proposed picnic fits the $50 budget.\nSandwiches $30\nDrinks $12\nPlates $5\nTotal $47\nRemaining: $3";
const markdownTask =
	"Check a $50 picnic budget for $30 sandwiches, $12 drinks and $5 plates. Report the budget, Total and Remaining in dollars. No external action.";
const markdownPicnic =
	"Budget: **$50**\nTotal: **$47** ($30 sandwiches + $12 drinks + $5 plates)\nRemaining: **$3**";
const previous = {
	workItemId: "work-1",
	title: "Picnic",
	disposition: "accepted",
	attempt: null,
	landed: false,
	check: null,
	waiting: null,
};
function report(summary: string) {
	return conversationWorkReport(
		[],
		{ card: previous },
		{
			card: {
				...previous,
				disposition: "completed",
				attempt: { id: "attempt-1", state: "finished", outcome: "succeeded" },
				notice: { turnId: "turn-1", text: "Provider cost $91." },
			},
			details: { attemptSummary: summary, checkFindings: null },
		},
	).message;
}

it.each([
	[picnic, task],
	[markdownPicnic, markdownTask],
])(
	"delivers the picnic answer verbatim without disclosing billing in the same report: %s",
	(summary, brief) => {
		const message = visibleWorkReport(report(summary), brief, summary);
		const facts = JSON.parse(message.split("\n").at(-2)!);
		expect(facts.attemptSummary).toBe(summary);
		expect(message).not.toContain("$91");
	},
);

it("retains the ordinary redactions for an unmatched budget, unverified remainder or billing report", () => {
	for (const [summary, brief] of [
		[picnic, "Plan a picnic with a $500 budget."],
		[picnic.replace("Remaining: $3", "Remaining: $4"), task],
		[`Provider costs:\n${picnic}`, task],
		[`${picnic}\nget_org_usage returned $77.`, task],
		[markdownPicnic, "Check a $60 picnic budget for $50 sandwiches."],
		[markdownPicnic.replace("**$3**", "**€3**"), markdownTask],
		[`${markdownPicnic}\nOpenAI plan usage: 27%`, markdownTask],
		[markdownPicnic.replace("**$3**", "**$3.01**"), markdownTask],
	] as const) {
		const message = report(summary);
		const shown = visibleWorkReport(message, brief, summary);
		expect(shown).toBe(withoutWorkFigures(message));
		expect(shown).not.toContain("$91");
		expect(shown).not.toContain("$77");
		expect(shown).not.toMatch(/Remaining: \$\d/);
	}
});
