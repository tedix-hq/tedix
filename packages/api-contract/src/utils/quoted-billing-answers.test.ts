import { expect, it } from "vite-plus/test";
import { withoutQuotedAnswers } from "./quoted-billing-answers";

it("keeps customer money in the clause next to a quoted billing read", () => {
	const note =
		"Picnic budget: €120.\nThe picnic cost EUR 85, with EUR 35 left, and get_org_usage returned 77 and 23 euros.\nRefund: 23 euros for picnic plates.";
	const expected =
		"Picnic budget: €120.\nThe picnic cost EUR 85, with EUR 35 left, and get_org_usage returned [see /usage] and [see /usage].\nRefund: 23 euros for picnic plates.";
	expect(withoutQuotedAnswers(note)).toBe(expected);
	expect(withoutQuotedAnswers(expected)).toBe(expected);
});

it("takes a quoted answer out of a task, also below the line that names the read", () => {
	const task = [
		"Fix the Usage page for 3 teams.",
		"",
		"get_tedi_usage returned on 2026-01-02 10:15 (work 41):",
		"",
		"| Tedi | Calls | Cost |",
		"| Ada | 4177 | $41.77 |",
		"",
		"That is 4177 tokens too many. Keep 2 retries.",
	].join("\n");
	const kept = withoutQuotedAnswers(task);
	expect(kept).not.toMatch(/4177|41\.77/);
	for (const words of [
		"Fix the Usage page for 3 teams.",
		"on 2026-01-02 10:15 (work 41):",
		"| Tedi | Calls | Cost |",
		"Keep 2 retries.",
	])
		expect(kept).toContain(words);
	expect(withoutQuotedAnswers(kept)).toBe(kept);
});

it("keeps the numbers of a task that quotes no answer, and its targets", () => {
	const plain =
		"Call get_org_usage with limit: 100.\n\nThe page may cost $5 a day.";
	expect(withoutQuotedAnswers(plain)).toBe(plain);
	const contract = {
		acceptanceContract: {
			doneLooksLike: "get_org_usage shows under 5% failed runs.",
		},
	};
	expect(withoutQuotedAnswers(contract)).toBe(contract);
});
