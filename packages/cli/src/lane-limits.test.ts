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

test("an owner-adopted empty allocation keeps route limits; an active task budget still applies", () => {
	const route = { maxCostUsd: 2, usdPerMillionTokens: 10 };
	const budget = { maxTokens: 0, maxCostUsd: 0 };
	const metadata = {
		ownerAdoptedDelegation: {
			parentAttemptId: "parent",
			adoptedAt: "2026-12-14T09:00:00.000Z",
			adoptedBy: "owner",
		},
	};
	expect(withTaskBudget(route, budget, metadata)).toEqual(route);
	expect(
		laneLimitReason(withTaskBudget(route, budget, metadata), initial),
	).toBeUndefined();
	expect(
		withTaskBudget({ ...route, maxCostUsd: 0 }, budget, metadata).maxCostUsd,
	).toBe(0);
	expect(
		withTaskBudget(route, { ...budget, maxTokens: 100 }, metadata).maxCostUsd,
	).toBe(0);
	expect(
		withTaskBudget(route, budget, { ...metadata, childDelegation: {} })
			.maxCostUsd,
	).toBe(0);
	expect(withTaskBudget(route, budget).maxCostUsd).toBe(0);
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
