import { expect, test } from "bun:test";
import { hasUsageLimits, laneLimitReason, withTaskBudget } from "./lane-limits";

const initial = { startedAt: 0, turns: 0, tokens: 0 };

test("a zero token cap on a route or saved receipt does not stop the Attempt", () => {
	const limits = { maxTokens: 0 };
	expect(hasUsageLimits(limits)).toBe(false);
	expect(laneLimitReason(limits, initial)).toBeUndefined();
	expect(laneLimitReason({ ...limits, maxCostUsd: 0 }, initial)).toBe(
		"Attempt estimated cost limit reached ($0)",
	);
});

test.each([
	{ route: 200, task: 0, cap: 200 },
	{ route: 0, task: 100, cap: 100 },
	{ route: 100, task: 200, cap: 100 },
	{ route: undefined, task: 0, cap: undefined },
])(
	"merges route $route and task $task into cap $cap",
	({ route, task, cap }) => {
		const limits = withTaskBudget(
			{ maxTokens: route },
			{ maxTokens: task, maxCostUsd: 1 },
		);
		expect(limits.maxTokens).toBe(cap);
		expect(laneLimitReason(limits, initial)).toBeUndefined();
		if (cap)
			expect(laneLimitReason(limits, { ...initial, tokens: cap })).toBe(
				`Attempt token limit reached (${cap} tokens)`,
			);
	},
);
