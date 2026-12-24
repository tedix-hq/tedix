import { expect, test } from "bun:test";
import { hasUsageLimits, laneLimitReason, withTaskBudget } from "./lane-limits";

const initial = { startedAt: 0, turns: 0, tokens: 0 };

test("zero token caps on a saved receipt or task do not require usage tracking or stop the Attempt", () => {
	for (const limits of [
		{ maxTokens: 0 },
		withTaskBudget({}, { maxTokens: 0, maxCostUsd: 1 }),
	]) {
		expect(hasUsageLimits(limits)).toBe(false);
		expect(laneLimitReason(limits, initial)).toBeUndefined();
	}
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
	const adopted = withTaskBudget(route, budget, metadata);
	expect(laneLimitReason(adopted, initial)).toBeUndefined();
	expect(
		laneLimitReason(adopted, { ...initial, tokens: 200_000 }),
	).toBeDefined();
	const zeroCostRoute = withTaskBudget({ maxCostUsd: 0 }, budget, metadata);
	expect(laneLimitReason(zeroCostRoute, initial)).toBeDefined();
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
])(
	"route $route and task $task stop the Attempt at $cap tokens",
	({ route, task, cap }) => {
		const limits = withTaskBudget(
			{ maxTokens: route },
			{ maxTokens: task, maxCostUsd: 1 },
		);
		expect(
			laneLimitReason(limits, { ...initial, tokens: cap - 1 }),
		).toBeUndefined();
		expect(laneLimitReason(limits, { ...initial, tokens: cap })).toBeDefined();
	},
);

test("cache reads count against a route token cap but not a task contract", () => {
	const usage = { ...initial, tokens: 620_000, cachedTokens: 550_000 };
	const budget = { maxTokens: 400_000, maxCostUsd: 5 };
	expect(laneLimitReason(withTaskBudget({}, budget), usage)).toBeUndefined();
	expect(
		laneLimitReason(withTaskBudget({ maxTokens: 400_000 }, budget), usage),
	).toBeDefined();
	expect(
		laneLimitReason(
			withTaskBudget({}, { ...budget, maxTokens: 70_000 }),
			usage,
		),
	).toContain("70000");
});
