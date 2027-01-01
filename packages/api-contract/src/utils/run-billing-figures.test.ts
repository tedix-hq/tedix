import { expect, it } from "vite-plus/test";
import {
	runReadWithoutFigures,
	withoutRunFigures,
} from "./run-billing-figures";

const figures = /77\.31|4,177|0\.4177|1\.91|41\.77/;

it("takes billing figures out of what a step saved and keeps the rest", () => {
	const saved = {
		workItemId: "work_a",
		attempts: [
			{
				summary: "Billing read: [see /usage].\nAll 12 tests pass.",
				costUsd: 0.4177,
			},
		],
	};
	const cut = `{"note":"Follow-up from inference cost.\\nSol 40 calls/1.91M input/$41.77; Kimi 9 successful calls/4,177 tokens`;
	for (const value of [saved, JSON.stringify(saved), cut, { result: cut }]) {
		const next = withoutRunFigures(value);
		const text = JSON.stringify(next);
		expect(text).not.toMatch(figures);
		expect(text).toContain("[see /usage]");
		expect(withoutRunFigures(next)).toEqual(next);
	}
	const next = JSON.parse(withoutRunFigures(JSON.stringify(saved)));
	expect(next.attempts[0].costUsd).toBe("[see /usage]");
	expect(next.attempts[0].summary).toContain("\nAll 12 tests pass.");
	expect(saved.attempts[0]!.costUsd).toBe(0.4177);
});

it("keeps a customer's own amounts and the bytes of a clean file", () => {
	const shop = {
		campaign: { name: "Winter", spend: 41.77, balance: 12, priceEur: 77.31 },
		note: "Orders brought in €4,177 and shipping stayed under €5.",
	};
	expect(withoutRunFigures(shop)).toBe(shop);
	const spaced = `{ "shop": ${JSON.stringify(shop)} }`;
	expect(withoutRunFigures(spaced)).toBe(spaced);
	const summary = {
		workItemId: "work_a",
		summary: "The run cost $52.88. The customer invoice was $64.",
	};
	expect(withoutRunFigures(summary).summary).toBe(
		"The run cost $…. The customer invoice was $64.",
	);
});

it("keeps chat text and approval receipts in a live run stream", () => {
	const event = (kind: string) => ({
		kind,
		createdAt: "2026-11-08T10:00:00.000Z",
		payload: { result: "Plan usage: 41.77%.", usage: { costUsd: 41.77 } },
	});
	const events = [
		event("message.completed"),
		event("approval.resolved"),
		event("tool.completed"),
	];
	const [message, approval, tool] = runReadWithoutFigures(events, true);
	expect([message, approval]).toEqual(events.slice(0, 2));
	expect(JSON.stringify(tool)).not.toMatch(figures);
	expect(tool!.payload.usage.costUsd).toBeNull();
	expect(JSON.stringify(runReadWithoutFigures(events, false))).not.toMatch(
		figures,
	);
});
