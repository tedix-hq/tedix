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
	["Send the quote?", "Yes, send the quote."],
	["Send the renewal quote to Morgan?", "Send Morgan the renewal quote first."],
])("rejects a restated ask: %s", (title, body) => {
	expect(
		checkDecisionCardCopy({
			title,
			body,
			recommendation: "Wait for signed terms.",
		}),
	).toContain("overlap");
});
