import { expect, it } from "bun:test";
import {
	conversationWorkReport,
	visibleWorkReport,
} from "./conversation-work-report";

const picnic =
	"The proposed picnic fits the $50 budget.\nSandwiches $30\nDrinks $12\nPlates $5\nTotal $47\nRemaining: $3";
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
	picnic,
	"Total spent: EUR 85 (45 + 28 + 12).\nMoney left from EUR 120: EUR 35.",
	"The party costs 85 euros and 35 euros remain.",
	"I used Tedix to add up the picnic receipts: total spent EUR 85, with EUR 35 left.",
])(
	"delivers the picnic answer verbatim without disclosing billing in the same report: %s",
	(summary) => {
		const message = visibleWorkReport(report(summary));
		const facts = JSON.parse(message.split("\n").at(-2)!);
		expect(facts.attemptSummary).toBe(summary);
		expect(message).not.toContain("$91");
	},
);

it("keeps the actual answer in a report with a charge in the same sentence", () => {
	const result =
		"get_org_usage returned EUR 77 and €23, and Tedix used the receipts to find total spent 85 euros, with EUR 35 left.";
	const expected =
		"get_org_usage returned [see /usage] and [see /usage], and Tedix used the receipts to find total spent 85 euros, with EUR 35 left.";
	const queued = report(result);
	expect(JSON.parse(queued.split("\n").at(-2)!).attemptSummary).toBe(expected);
	expect(visibleWorkReport(queued.replace(expected, result))).toBe(queued);
});

it.each([
	["Provider costs:\n$77", "$77"],
	["get_org_usage returned EUR 77.", "EUR 77"],
	["OpenAI plan usage: 27%", "27%"],
	["Tedix balance: 77 credits", "77 credits"],
	["The Tedix plan will cost EUR 77 per month", "EUR 77"],
	["OpenAI billed this run EUR 77 for output tokens.", "EUR 77"],
])("withholds the billing quote in a task result: %s", (summary, amount) => {
	const shown = visibleWorkReport(report(`${picnic}\n\n${summary}`));
	expect(JSON.parse(shown.split("\n").at(-2)!).attemptSummary).toContain(
		picnic,
	);
	expect(shown).not.toContain(amount);
});
