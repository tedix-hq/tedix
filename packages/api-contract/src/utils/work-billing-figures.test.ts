import { expect, it } from "vite-plus/test";
import {
	withoutBillingFigures,
	withoutBillingFigureText,
	withoutHomeRunCosts,
} from "./work-billing-figures";

// Synthetic figures: 41.7 and 58.3 percent, 612.44 and 7.19 dollars.
const FIGURE = /41\.7|58\.3|612\.44|7\.19|17\.6|9\.4/;

it("masks plan, balance and cost figures in a runner's note and keeps the rest", () => {
	const reason =
		"Allowance pacing chose codex/example high: its subscription is forecast to reset with allowance unused (Weekly within pace: 41.7% used, 17.6 points for today, forecast 9.4 today, 9.4 per run, 58.3% left at reset). 73% expected success, with 7 verified successes on this route. About $7.19 per run. Estimated $7.19 per landing including retries.";
	const note = withoutBillingFigureText(
		`Clef chose Codex: ${reason} Codex finished 40 of 50 tasks in 14 days\nRunner choice: ${JSON.stringify(
			{
				workVersion: 3,
				reason,
				selected: { executor: "t3", model: "codex/example", reason },
				scoring: {
					choices: [
						{
							key: "a",
							expectedCostUsd: 7.19,
							creditPool: { remainingUsd: 612.44 },
							allowance: { state: "within_pace", summary: "41.7% used" },
						},
					],
				},
			},
		)}`,
	);
	expect(note).not.toMatch(FIGURE);
	expect(note).toContain("73% expected success, with 7 verified");
	expect(note).toContain("Codex finished 40 of 50 tasks in 14 days");
	// A restarted runner reads its saved pick from this line.
	const line = note.split("\n")[1]!;
	expect(JSON.parse(line.slice("Runner choice: ".length))).toMatchObject({
		workVersion: 3,
		selected: { executor: "t3", model: "codex/example" },
		scoring: { choices: [{ key: "a", expectedCostUsd: null }] },
	});
});

it.each([
	"Allowance pacing chose codex: credits cover this run (Example credits: $612.44 left, about 17.6 hours at the recorded spend rate).",
	'Runner choice: {"scoring":{"choices":[{"expectedCostUsd":7.19,"usedPercent":41.7,"reason":"cut he',
	"Allowance pacing chose codex (Weekly within pace: 41.7). 73% expected success",
	"Allowance pacing chose codex (Weekly within pace: 41.7% used, 17.6). More",
	"Codex is ahead of its weekly pace: Weekly 41.7% used, pace allows 58.3% by now, 9.4% reserve, resets 2026-12-30T10:00:00.000Z, burn 9.4 points/hour, floor in 17.6 hours",
	"codex: 41.7% remaining is at or below the 58.3% near-limit",
	"Work cost exceeded its alert limit. Settled spend is $612.44 against a limit of $7.19 USD.",
	"Cost per landed Work: codex/example $7.19 plan share; other $612.44.",
])("masks every figure in %s", (text) => {
	expect(withoutBillingFigureText(text)).not.toMatch(FIGURE);
});

it.each([
	"The invoice for $612.44 is 41.7% paid. Estimated cost: $7.19 for the venue.",
	"Disk is 58.3% used on the test host, 41.7% left.",
])("leaves people's own text alone: %s", (text) => {
	expect(withoutBillingFigureText(text)).toBe(text);
});

it("keeps token counts, run times and a task's own limits", () => {
	const kept = {
		runnerMetrics: { tokensIn: 1200, wallTimeMs: 900, costBasis: "unknown" },
		taskContract: { budget: { maxCostUsd: 5 } },
		startedAt: new Date(0),
	};
	expect(withoutBillingFigures(kept)).toEqual(kept);
});

it("removes a Home run's own cost without touching a tool's result", () => {
	expect(
		withoutHomeRunCosts({
			run: {
				settledCharge: { credits: 612, chargeCount: 1 },
				usage: { totalTokens: 9, costUsd: 7.19, pricing: { a: 1 } },
			},
			toolResult: { balance: 612.44, costUsd: 7.19 },
		}),
	).toEqual({
		run: { usage: { totalTokens: 9, costUsd: null, pricing: null } },
		toolResult: { balance: 612.44, costUsd: 7.19 },
	});
});
