import { expect, it } from "bun:test";
import { publicCapturedWorkResult } from "@tedix/api-contract/utils/billing-result-text";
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

it("relays the stored result with only the returned figures withheld", () => {
	const result =
		"get_org_usage returned — EUR 21,(after a discount) €40. Picnic: EUR 85, with EUR 35 left.";
	const summary = publicCapturedWorkResult(result, [{ values: [21, 40] }]);
	const queued = report(summary);
	const message = visibleWorkReport(queued);
	expect(JSON.parse(message.split("\n").at(-2)!).attemptSummary).toBe(
		"get_org_usage returned — [see /usage],(after a discount) [see /usage]. Picnic: EUR 85, with EUR 35 left.",
	);
});
