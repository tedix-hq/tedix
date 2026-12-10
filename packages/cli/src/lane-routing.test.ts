import { routingPolicySchema } from "@tedix/api-contract/schemas/runner-policy";
import { describe, expect, it } from "bun:test";
import {
	describeRoutingPolicy,
	describeUsage,
	nearUsageLimit,
	routeLocalWork,
	executorBackoff,
	backoffEta,
	isProviderAuthFailure,
	statedResetAt,
	parseBudgetSignal,
	weeklyPace,
	resumeThenFresh,
	LocalExecutorCapacityError,
	balanceTools,
	routePool,
	withDiscoveredDirectRoutes,
	withDiscoveredThreadHostRoutes,
} from "./lane-routing";
import { testRoutingPolicy } from "./lane-routing.fixture";

const available = {
	codex: { available: true },
	"claude-code": { available: true },
	cursor: { available: true },
	opencode: { available: true },
	devin: { available: true },
	tedi: { available: false },
};

it("spreads a day's picks by live weekly and credit resources, preserving model pins", () => {
	const now = Date.now();
	const policy = structuredClone(testRoutingPolicy);
	policy.tools = {
		codex: {
			strengths: "example",
			menu: [
				{ difficulty: "mechanical", model: "small" },
				{ difficulty: "general", model: "standard" },
				{ difficulty: "hard", model: "strong" },
			],
		},
		opencode: {
			strengths: "example",
			menu: [
				{ difficulty: "mechanical", model: "example/small" },
				{ difficulty: "hard", model: "example/strong" },
			],
		},
	};
	const budgets = {
		codex: parseBudgetSignal(
			{
				primary: { used_percent: 30, window_minutes: 300 },
				secondary: { used_percent: 20, window_minutes: 10080 },
				credits: { balance: "0" },
			},
			now,
		),
		"claude-code": parseBudgetSignal({ seven_day: { utilization: 60 } }, now),
		opencode: parseBudgetSignal(
			{ credits: { balance: 2000, total: 10000 } },
			now,
		),
	};
	const picks: Partial<Record<"codex" | "claude-code" | "opencode", number>> =
		{};
	const executors = ["codex", "claude-code", "opencode"] as const;
	for (let index = 0; index < 140; index++) {
		const choice = balanceTools(executors, budgets, policy, picks, now);
		expect(choice.weighted).toBe(true);
		const executor = choice.executor as (typeof executors)[number];
		picks[executor] = (picks[executor] ?? 0) + 1;
	}
	expect(picks).toEqual({ codex: 80, "claude-code": 40, opencode: 20 });
	expect(balanceTools(executors, {}, policy, picks, now)).toMatchObject({
		weighted: false,
		executor: "codex",
	});
	expect(
		balanceTools(
			executors,
			budgets,
			policy,
			picks,
			now + policy.signalMaxAgeMs + 1,
		).weighted,
	).toBe(false);
	for (const [work, model] of [
		[{ size: "small" }, "small"],
		[{}, "standard"],
		[{ size: "small", risk: "high" }, "strong"],
	] as const) {
		expect(
			routeLocalWork(
				{ executor: "codex", ...work },
				policy,
				available,
				budgets,
				now,
			).model,
		).toBe(model);
	}
	policy.workModels = [
		{ workItemId: "pinned", executor: "codex", model: "exact" },
	];
	expect(
		routeLocalWork(
			{ executor: "any-local", id: "pinned", risk: "high" },
			policy,
			available,
			budgets,
			now,
		),
	).toMatchObject({ executor: "codex", model: "exact", balance: undefined });
	expect(
		routeLocalWork(
			{ executor: "opencode", risk: "high" },
			policy,
			available,
			budgets,
			now,
		).model,
	).toBe("example/strong");
});
it("defaults unconfigured Devin routes to free SWE-2.1 while preserving menu choices and pins", () => {
	const policy = structuredClone(testRoutingPolicy);
	policy.rules = [
		{
			name: "general",
			tags: [],
			sizes: [],
			risks: [],
			routes: [{ executor: "devin" }],
		},
	];
	const work = { executor: "devin", id: "example" };
	expect(routeLocalWork(work, policy, available, {}).model).toBe(
		"swe-2-1-high",
	);
	policy.tools = {
		devin: {
			strengths: "Coding",
			menu: [
				{ difficulty: "mechanical", model: "swe-2-flash-medium", unitCost: 0 },
				{ difficulty: "general", model: "swe-2-1-high", unitCost: 0 },
				{ difficulty: "hard", model: "swe-2-1-max", unitCost: 0 },
				{ difficulty: "hard", model: "example-paid-high", unitCost: 10 },
			],
		},
	};
	expect(
		routeLocalWork({ ...work, size: "small" }, policy, available, {}).model,
	).toBe("swe-2-flash-medium");
	expect(
		routeLocalWork({ ...work, risk: "high" }, policy, available, {}).model,
	).toBe("swe-2-1-max");
	expect(
		routeLocalWork(work, policy, available, {}, Date.now(), {
			modelChoice: policy.tools.devin!.menu![3],
		}).model,
	).toBe("example-paid-high");
	policy.workModels = [
		{ workItemId: work.id, executor: "devin", model: "example-pinned-high" },
	];
	expect(routeLocalWork(work, policy, available, {}).model).toBe(
		"example-pinned-high",
	);
});

describe("local capability routing", () => {
	it("offers Browser Work only on routes with browser or computer use", () => {
		const policy = structuredClone(testRoutingPolicy);
		policy.rules[0]!.routes = [
			{ executor: "codex" },
			{ executor: "claude-code", capabilities: ["computer-use"] },
		];
		expect(
			routeLocalWork(
				{ executor: "any-local", risk: "high", requiresBrowser: true },
				policy,
				available,
				{},
			),
		).toMatchObject({
			executor: "claude-code",
			skipped: [
				expect.stringContaining(
					"codex: has no browser or computer use capability",
				),
			],
		});
	});

	it("reroutes a capability blocker past its reporting executor and routes without the capability", () => {
		const policy = structuredClone(testRoutingPolicy);
		policy.rules[0]!.routes = [
			{ executor: "codex", capabilities: ["browser-use"] },
			{ executor: "opencode" },
			{ executor: "claude-code", capabilities: ["browser-use"] },
		];
		expect(
			routeLocalWork(
				{
					executor: "any-local",
					risk: "high",
					capabilities: ["browser-use"],
					excludedExecutors: ["codex"],
				},
				policy,
				available,
				{},
			).executor,
		).toBe("claude-code");
	});

	it("retains each route's settings when pinned or falling back and rejects incompatible modes", () => {
		const policy = structuredClone(testRoutingPolicy);
		policy.rules[0]!.routes[0] = {
			executor: "codex",
			limits: { maxTurns: 3 },
			effort: "high",
			permission: { sandbox: "read-only", approval: "never" },
		};
		policy.rules[0]!.routes[1] = {
			executor: "claude-code",
			effort: "low",
			permission: { mode: "dontAsk" },
		};
		policy.rules[1]!.routes = policy.rules[1]!.routes.filter(
			(route) => route.executor !== "codex",
		);
		const parsed = routingPolicySchema.parse(policy);
		expect(
			routeLocalWork(
				{ executor: "codex", size: "small" },
				parsed,
				available,
				{},
			),
		).toMatchObject({
			limits: { maxTurns: 3 },
			effort: "high",
			permission: { sandbox: "read-only", approval: "never" },
		});
		expect(
			routeLocalWork(
				{ executor: "any-local", risk: "high" },
				parsed,
				{ ...available, codex: { available: false } },
				{},
			),
		).toMatchObject({
			executor: "claude-code",
			effort: "low",
			permission: { mode: "dontAsk" },
		});
		policy.rules[0]!.routes[1]!.permission = { sandbox: "danger-full-access" };
		expect(() => routingPolicySchema.parse(policy)).toThrow(
			"only supported by Codex",
		);
	});
	it("uses the first configured route for small mechanical work", () => {
		expect(
			routeLocalWork(
				{ executor: "any-local", tags: ["mechanical"], size: "small" },
				testRoutingPolicy,
				available,
				{},
			).executor,
		).toBe("opencode");
	});
	it("keeps security work on strong routes even with mechanical tags", () => {
		const route = routeLocalWork(
			{
				executor: "any-local",
				tags: ["mechanical", "security"],
				size: "small",
			},
			testRoutingPolicy,
			available,
			{},
		);
		expect(route.executor).toBe("codex");
		expect(route.rule).toBe("hard");
	});
	it.each([
		["codex", 10],
		["codex", 0],
		["any-local", 10],
		["any-local", 0],
	] as const)(
		"keeps Codex eligible for %s at %i reported allowance",
		(executor, remainingPercent) => {
			const now = 1_000_000;
			// Weekly pacing is a separate rule; this checks the near-limit only.
			const policy = structuredClone(testRoutingPolicy);
			policy.paceReservePercent = { codex: 0 };
			const budget = {
				observedAt: now,
				source: "native" as const,
				remainingPercent,
				resetAt: now + 5000,
			};
			expect(
				routeLocalWork({ executor }, policy, available, { codex: budget }, now)
					.executor,
			).toBe("codex");
			expect(budget.remainingPercent).toBe(remainingPercent);
			// Codex in backoff is a first choice, not a cage: an unkept
			// assignment falls through to the rule's next route.
			expect(
				routeLocalWork(
					{ executor: "codex" },
					policy,
					available,
					{ codex: { ...budget, backoffUntil: now + 5000 } },
					now,
				).executor,
			).toBe("claude-code");
			expect(() =>
				routeLocalWork(
					{ executor: "codex", keepsTool: true },
					policy,
					available,
					{ codex: { ...budget, backoffUntil: now + 5000 } },
					now,
				),
			).toThrow(LocalExecutorCapacityError);
			expect(
				routeLocalWork(
					{ executor: "any-local" },
					policy,
					available,
					{ codex: { ...budget, backoffUntil: now + 5000 } },
					now,
				).executor,
			).not.toBe("codex");
		},
	);

	it("falls back on near limits, cooldown and unavailable backends", () => {
		const now = Date.now();
		expect(
			routeLocalWork(
				{ executor: "any-local" },
				testRoutingPolicy,
				{ ...available, opencode: { available: false } },
				{
					codex: {
						observedAt: now,
						source: "error",
						backoffUntil: now + 5000,
					},
					"claude-code": {
						observedAt: now,
						source: "native",
						remainingPercent: 2,
						resetAt: now + 5000,
					},
				},
				now,
			).executor,
		).toBe("devin");
	});
	it("pins the executor but takes its configured route model", () => {
		expect(
			routeLocalWork({ executor: "devin" }, testRoutingPolicy, available, {})
				.model,
		).toBe("general-devin");
		expect(
			routeLocalWork(
				{ executor: "devin", tags: ["mechanical"] },
				testRoutingPolicy,
				available,
				{},
			).model,
		).toBe("small-devin");
	});
	it("uses the pinned executor's configured model from another rule", () => {
		const route = routeLocalWork(
			{ executor: "devin", tags: ["security"], risk: "high" },
			testRoutingPolicy,
			available,
			{},
		);
		expect(route.executor).toBe("devin");
		expect(route.rule).toBe("hard");
		expect(route.model).toBe("small-devin");
	});
	it("pools every rule's routes, keeping the Work's own rule's copy and limits first", () => {
		const policy = structuredClone(testRoutingPolicy);
		const shared = { executor: "codex" as const, model: "shared-example" };
		policy.rules[1]!.routes.push({ ...shared, limits: { maxTurns: 5 } });
		policy.rules[2]!.routes.unshift({ ...shared, limits: { maxTurns: 50 } });
		const pool = routePool({ tags: ["mechanical"] }, policy);
		expect(pool.name).toBe("mechanical");
		expect(pool.routes.slice(0, 5)).toEqual(policy.rules[1]!.routes);
		expect(pool.routes.filter((route) => route.model === shared.model)).toEqual(
			[{ ...shared, limits: { maxTurns: 5 } }],
		);
		expect(pool.routes).toHaveLength(
			new Set(policy.rules.flatMap((rule) => rule.routes)).size - 1,
		);
	});
	it("uses free SWE-2.1 when no rule routes the pinned Devin executor", () => {
		const policy = structuredClone(testRoutingPolicy);
		for (const rule of policy.rules)
			rule.routes = rule.routes.filter((route) => route.executor !== "devin");
		expect(
			routeLocalWork({ executor: "devin" }, policy, available, {}).model,
		).toBe("swe-2-1-high");
	});
	it("pins one Work item's model on its exact executor and leaves other Work unchanged", () => {
		const pinned = "33333333-3333-4333-8333-333333333333";
		const second = "11111111-1111-4111-8111-111111111111";
		const other = "22222222-2222-4222-8222-222222222222";
		const policy = routingPolicySchema.parse({
			...structuredClone(testRoutingPolicy),
			workModels: [
				{
					workItemId: pinned,
					executor: "devin",
					model: "claude-opus-5-5-medium",
				},
				{ workItemId: second, executor: "devin", model: "swe-2-medium" },
			],
		});
		expect(
			routeLocalWork({ executor: "devin", id: pinned }, policy, available, {}),
		).toMatchObject({
			executor: "devin",
			model: "claude-opus-5-5-medium",
		});
		// A second Work item pinned on the same executor keeps its own pin.
		expect(
			routeLocalWork({ executor: "devin", id: second }, policy, available, {})
				.model,
		).toBe("swe-2-medium");
		// Work with no pin on the same executor keeps the route's model.
		expect(
			routeLocalWork({ executor: "devin", id: other }, policy, available, {})
				.model,
		).toBe("general-devin");
		expect(
			routeLocalWork({ executor: "devin" }, policy, available, {}).model,
		).toBe("general-devin");
	});
	it("fails closed on another executor for a pinned Work item", () => {
		const pinned = "33333333-3333-4333-8333-333333333333";
		const policy = routingPolicySchema.parse({
			...structuredClone(testRoutingPolicy),
			workModels: [
				{
					workItemId: pinned,
					executor: "devin",
					model: "claude-opus-5-5-medium",
				},
			],
		});
		// The item's id matches but its assigned executor does not.
		expect(() =>
			routeLocalWork({ executor: "codex", id: pinned }, policy, available, {}),
		).toThrow("pins its model to devin");
		expect(() =>
			routeLocalWork(
				{ executor: "claude-code", id: pinned },
				policy,
				available,
				{},
			),
		).toThrow("No eligible local executor");
		// An any-local assignment can only take the pinned executor's route.
		expect(
			routeLocalWork(
				{ executor: "any-local", id: pinned },
				policy,
				available,
				{},
			),
		).toMatchObject({ executor: "devin", model: "claude-opus-5-5-medium" });
		// The pinned executor down: the item waits rather than rerouting.
		expect(() =>
			routeLocalWork(
				{ executor: "any-local", id: pinned },
				policy,
				{
					...available,
					devin: { available: false, reason: "probe failed" },
				},
				{},
			),
		).toThrow("No eligible local executor");
	});
	it("routes a dispatch-plan declared model requirement to its exact executor and model", () => {
		const pinned = "99d88a27-819b-4683-9563-21e03a4d2b28";
		const other = "22222222-2222-4222-8222-222222222222";
		const required = { executor: "devin", model: "swe-2-medium" };
		// An any-local assignment takes the declared executor and model.
		expect(
			routeLocalWork(
				{ executor: "any-local", id: pinned, required },
				testRoutingPolicy,
				available,
				{},
			),
		).toMatchObject({ executor: "devin", model: "swe-2-medium" });
		// The requirement wins over a stale assignment and a local pin.
		const policy = routingPolicySchema.parse({
			...structuredClone(testRoutingPolicy),
			workModels: [
				{ workItemId: pinned, executor: "codex", model: "local-pin" },
			],
		});
		expect(
			routeLocalWork(
				{ executor: "codex", id: pinned, required },
				policy,
				available,
				{},
			),
		).toMatchObject({ executor: "devin", model: "swe-2-medium" });
		// A second Work on the same runner keeps the route's model.
		expect(
			routeLocalWork(
				{ executor: "any-local", id: other },
				policy,
				available,
				{},
			).executor,
		).not.toBe("devin");
		// The declared executor down: the item waits rather than rerouting.
		expect(() =>
			routeLocalWork(
				{ executor: "any-local", id: pinned, required },
				testRoutingPolicy,
				{ ...available, devin: { available: false, reason: "probe failed" } },
				{},
			),
		).toThrow("No eligible local executor");
	});
	it("rejects duplicate model pins for one Work item and executor", () => {
		const pinned = "33333333-3333-4333-8333-333333333333";
		expect(() =>
			routingPolicySchema.parse({
				...structuredClone(testRoutingPolicy),
				workModels: [
					{ workItemId: pinned, executor: "devin", model: "a" },
					{ workItemId: pinned, executor: "devin", model: "b" },
				],
			}),
		).toThrow("Duplicate model pin");
		// The same pin for a different Work item, and other executors for
		// this one, are distinct entries.
		expect(() =>
			routingPolicySchema.parse({
				...structuredClone(testRoutingPolicy),
				workModels: [
					{ workItemId: pinned, executor: "devin", model: "a" },
					{ workItemId: pinned, executor: "codex", model: "b" },
					{
						workItemId: "22222222-2222-4222-8222-222222222222",
						executor: "devin",
						model: "b",
					},
				],
			}),
		).not.toThrow();
	});
	it("never changes a pinned assignment and never downgrades outside the rule", () => {
		expect(() =>
			routeLocalWork(
				{ executor: "codex", keepsTool: true },
				testRoutingPolicy,
				available,
				{
					codex: {
						observedAt: Date.now(),
						source: "error",
						backoffUntil: Date.now() + 5000,
					},
				},
			),
		).toThrow("No eligible");
		expect(() =>
			routeLocalWork(
				{ executor: "any-local", risk: "high" },
				testRoutingPolicy,
				{
					...available,
					codex: { available: false },
					"claude-code": { available: false },
					opencode: { available: false },
				},
				{},
			),
		).toThrow("No eligible");
	});
	it("types only known active capacity pauses without relaxing the route", () => {
		const now = 1_000_000;
		for (const { executor, budget } of [
			{
				executor: "claude-code",
				budget: {
					observedAt: now,
					source: "native" as const,
					remainingPercent: 10,
					resetAt: now + 1000,
				},
			},
			{
				executor: "codex",
				budget: {
					observedAt: 1,
					source: "error" as const,
					backoffUntil: now + 1000,
				},
			},
		]) {
			expect(() =>
				routeLocalWork(
					{ executor, keepsTool: true },
					testRoutingPolicy,
					available,
					{ [executor]: budget },
					now,
				),
			).toThrow(LocalExecutorCapacityError);
			try {
				routeLocalWork(
					{ executor },
					testRoutingPolicy,
					{ ...available, [executor]: { available: false } },
					{ [executor]: budget },
					now,
				);
				throw new Error("Unavailable executor unexpectedly admitted");
			} catch (error) {
				expect(error).not.toBeInstanceOf(LocalExecutorCapacityError);
				expect(String(error)).toContain("No eligible local executor");
			}
		}
		expect(() =>
			routeLocalWork(
				{ executor: "unknown" },
				testRoutingPolicy,
				available,
				{},
				now,
			),
		).not.toThrow(LocalExecutorCapacityError);
	});

	it("names each rejected route's cause in the skip reason", () => {
		const now = 1_000_000;
		let thrown: unknown;
		try {
			routeLocalWork(
				{ executor: "any-local" },
				testRoutingPolicy,
				{
					codex: {
						available: false,
						reason: "codex --version exited 1 after 87 ms",
					},
					"claude-code": { available: true },
					cursor: { available: true },
					opencode: { available: true },
					tedi: { available: false },
					devin: {
						available: false,
						reason: "devin --version timed out after 5000 ms",
					},
				},
				{
					"claude-code": {
						observedAt: now,
						source: "native",
						remainingPercent: 2,
						resetAt: now + 5000,
					},
					opencode: {
						observedAt: now,
						source: "error",
						backoffUntil: now + 60_000,
					},
				},
				now,
			);
		} catch (error) {
			thrown = error;
		}
		const message = String(thrown);
		expect(thrown).toBeInstanceOf(LocalExecutorCapacityError);
		expect(message).toContain("No eligible local executor for general");
		expect(message).toContain("codex: codex --version exited 1 after 87 ms");
		expect(message).toContain(
			`claude-code: 2% remaining is at or below the 10% near-limit until ${new Date(now + 5000).toISOString()}`,
		);
		expect(message).toContain(
			`opencode: budget backoff until ${new Date(now + 60_000).toISOString()}`,
		);
		expect(message).toContain("devin: devin --version timed out after 5000 ms");
		expect(message).toContain(
			"assignments and capability requirements retained",
		);
	});
	it("gives a fresh Codex week a lead without requiring a second window", () => {
		const now = Date.parse("2026-12-03T16:41:00Z");
		const budget = parseBudgetSignal(
			{
				primary: {
					used_percent: 3,
					window_minutes: 10080,
					resets_at: Date.parse("2026-12-10T07:41:00Z") / 1000,
				},
			},
			now,
		);
		expect(
			routeLocalWork(
				{ executor: "codex" },
				testRoutingPolicy,
				available,
				{ codex: budget },
				now,
			),
		).toMatchObject({
			executor: "codex",
			pace: { ahead: false, allowedPercent: 14.6 },
		});
	});
	it("reduces effort when a weekly window is forecast to hit the floor, then skips at the floor", () => {
		const now = Date.parse("2026-12-03T03:02:00Z");
		const resetAt = Date.parse("2026-12-07T04:00:00Z");
		const weekly = (observedAt: number, usedPercent: number) => ({
			observedAt,
			source: "native" as const,
			windows: [{ name: "Weekly", usedPercent, resetAt }],
		});
		const policy = structuredClone(testRoutingPolicy);
		policy.paceReservePercent = { "claude-code": 30 };
		const prior = weekly(now - 8 * 3_600_000, 45);
		const work = { executor: "claude-code" as const, keepsTool: false };
		const routed = routeLocalWork(
			work,
			policy,
			{
				"claude-code": available["claude-code"],
			},
			{ "claude-code": { ...weekly(now, 53), previousUsage: prior } },
			now,
		);
		expect(routed).toMatchObject({
			executor: "claude-code",
			effort: "low",
			pace: {
				ahead: true,
				burnPercentPerHour: 1,
				hoursToFloor: 37,
				forecastAhead: true,
			},
		});
		const atFloor = routeLocalWork(
			work,
			policy,
			available,
			{
				"claude-code": { ...weekly(now, 90), previousUsage: prior },
			},
			now,
		);
		expect(atFloor.executor).toBe("codex");
		expect(atFloor.skipped[0]).toContain("at the weekly allowance floor");
		const otherWindow = {
			...prior,
			windows: [{ ...prior.windows[0]!, resetAt: resetAt - 168 * 3_600_000 }],
		};
		expect(
			weeklyPace(
				policy,
				"claude-code",
				{ ...weekly(now, 53), previousUsage: otherWindow },
				now,
			)?.burnPercentPerHour,
		).toBeUndefined();
	});
	it("releases the weekly reserve through the final day while enforcing each executor floor", () => {
		const now = 1_000_000_000;
		const hour = 3_600_000;
		const policy = structuredClone(testRoutingPolicy);
		policy.nearLimitPercentByExecutor = { "claude-code": 10, codex: 20 };
		policy.paceReservePercent = { "claude-code": 40 };
		const budget = {
			observedAt: now,
			source: "native" as const,
			windows: [{ name: "Weekly", usedPercent: 87, resetAt: now + hour }],
		};
		const routed = routeLocalWork(
			{ executor: "claude-code" },
			policy,
			available,
			{ "claude-code": budget, codex: budget },
			now,
		);
		expect(routed).toMatchObject({
			executor: "claude-code",
			pace: { allowedPercent: 89, ahead: false },
		});
		expect(weeklyPace(policy, "codex", budget, now)).toMatchObject({
			floorReached: true,
			allowedPercent: 80,
		});
		expect(
			weeklyPace(policy, "claude-code", budget, now - 30 * hour),
		).toMatchObject({ ahead: true });
	});
	it("does not pace short or status-only readings as weekly allowances", () => {
		const now = 1_800_000_000_000;
		const resetAt = now + 3_600_000;
		const primary = parseBudgetSignal(
			{ primary: { used_percent: 60, resets_at: resetAt / 1000 } },
			now,
		);
		expect(
			routeLocalWork(
				{ executor: "codex" },
				testRoutingPolicy,
				available,
				{ codex: primary },
				now,
			),
		).toMatchObject({ executor: "codex" });
		for (const hours of [1, 12]) {
			const warning = parseBudgetSignal(
				{ status: "allowed_warning", resetsAt: now / 1000 + hours * 3600 },
				now,
			);
			expect(weeklyPace({}, "claude-code", warning, now)).toBeUndefined();
			expect(warning.remainingPercent).toBe(10);
		}
		expect(
			weeklyPace(
				{},
				"claudeAgent",
				{
					source: "native",
					observedAt: now,
					windows: [{ name: "Usage", usedPercent: 60, resetAt }],
				},
				now,
			),
		).toBeUndefined();
	});
	it("keeps inferred cadence tied to the same receipt through its reset", () => {
		const observedAt = 1_800_000_000_000;
		const resetAt = observedAt + 12 * 3_600_000;
		const aggregate = {
			source: "native" as const,
			observedAt,
			remainingPercent: 44,
			resetAt,
		};
		for (const receipt of [
			aggregate,
			{
				...aggregate,
				windows: [{ name: "Usage", usedPercent: 56, resetAt }],
			},
		]) {
			for (const now of [observedAt, resetAt - 1]) {
				expect(weeklyPace({}, "codex", receipt, now)?.resetAt).toBe(resetAt);
			}
			expect(weeklyPace({}, "codex", receipt, resetAt)).toBeUndefined();
		}
	});
	it("uses reported cadence instead of inferring it from the display name", () => {
		const now = 1_800_000_000_000;
		const signal = (limit_name: string, window_minutes: number) =>
			parseBudgetSignal(
				{
					limit_name,
					primary: {
						used_percent: 60,
						window_minutes,
						resets_at: now / 1000 + 3600,
					},
				},
				now,
			);
		expect(
			weeklyPace({}, "codex", signal("Monthly plan", 10080), now),
		).toMatchObject({ window: "Monthly plan Weekly" });
		expect(
			weeklyPace({}, "codex", signal("Weekly plan", 300), now),
		).toBeUndefined();
	});
	it("paces an unnamed weekly allowance on its final day alongside monthly usage", () => {
		const now = 1_800_000_000_000;
		const hour = 3_600_000;
		const quota = {
			source: "native" as const,
			observedAt: now,
			windows: [
				{ name: "5-hour", usedPercent: 10, resetAt: now + hour / 2 },
				{ name: "Usage", usedPercent: 60, resetAt: now + 12 * hour },
				{ name: "Monthly", usedPercent: 10, resetAt: now + 48 * hour },
			],
		};
		expect(weeklyPace({}, "claudeAgent", quota, now)).toMatchObject({
			window: "Usage",
			allowedPercent: 88,
			ahead: false,
		});
		quota.windows[1]!.resetAt = now + hour;
		expect(weeklyPace({}, "claudeAgent", quota, now)).toMatchObject({
			window: "Usage",
			allowedPercent: 89.8,
			ahead: false,
		});
	});
	it("ages measured native quota without discarding a hard rejection", () => {
		const now = 1_800_000_000_000;
		const signal = {
			unifiedWindows: {
				seven_day: { utilization: 0.5, resetsAt: now / 1000 + 3600 },
				seven_day_opus: { utilization: 1, resetsAt: now / 1000 },
			},
		};
		const route = (status: string, resetsAt?: number) =>
			routeLocalWork(
				{ executor: "claude-code", keepsTool: true },
				testRoutingPolicy,
				available,
				{
					"claude-code": parseBudgetSignal(
						{ ...signal, status, resetsAt },
						now - 1000,
					),
				},
				now,
			);
		expect(route("allowed").executor).toBe("claude-code");
		expect(() => route("rejected")).toThrow("0% remaining");
		expect(route("rejected", now / 1000).executor).toBe("claude-code");
	});
	it("names the probe cause when a pinned executor is unavailable", () => {
		expect(() =>
			routeLocalWork(
				{ executor: "codex" },
				testRoutingPolicy,
				{
					...available,
					codex: {
						available: false,
						reason: "codex --version timed out after 5000 ms",
					},
				},
				{},
			),
		).toThrow(
			"No eligible local executor for general (codex: codex --version timed out after 5000 ms); assignments and capability requirements retained",
		);
	});
	it("pauses instead of failing when the version probe only timed out", () => {
		expect(() =>
			routeLocalWork(
				{ executor: "codex" },
				testRoutingPolicy,
				{
					...available,
					codex: {
						available: false,
						transient: true,
						reason: "codex --version timed out twice",
					},
				},
				{},
			),
		).toThrow(LocalExecutorCapacityError);
	});
	it("ignores expired native readings but preserves an explicit cooldown", () => {
		expect(
			routeLocalWork(
				{ executor: "any-local" },
				testRoutingPolicy,
				available,
				{ codex: { observedAt: 1, source: "native", remainingPercent: 0 } },
				1_000_000,
			).executor,
		).toBe("codex");
	});
	it("never lets a quota reading older than signalMaxAgeMs block dispatch", () => {
		const now = 1_000_000;
		// A saved reading days old whose weekly reset still lies ahead was
		// kept "fresh" by that reset and skipped every claude-code dispatch.
		const stale = {
			observedAt: now - 4 * 86_400_000,
			source: "native" as const,
			remainingPercent: 10,
			resetAt: now + 5 * 60 * 60_000,
			windows: [
				{ name: "Weekly", usedPercent: 50, resetAt: now + 5 * 60 * 60_000 },
			],
		};
		expect(
			routeLocalWork(
				{ executor: "claude-code", keepsTool: true },
				testRoutingPolicy,
				available,
				{ "claude-code": stale },
				now,
			).executor,
		).toBe("claude-code");
		// The same shape observed now is a real near-limit and still blocks.
		expect(() =>
			routeLocalWork(
				{ executor: "claude-code", keepsTool: true },
				testRoutingPolicy,
				available,
				{ "claude-code": { ...stale, observedAt: now } },
				now,
			),
		).toThrow(LocalExecutorCapacityError);
	});
	it("offers Work whose first-choice tool is in backoff to the next route", () => {
		const now = 1_000_000;
		const budgets = {
			codex: {
				observedAt: now,
				source: "error" as const,
				backoffUntil: now + 4 * 86_400_000,
			},
		};
		const route = routeLocalWork(
			{ executor: "codex" },
			testRoutingPolicy,
			available,
			budgets,
			now,
		);
		expect(route.executor).toBe("claude-code");
		expect(route.skipped?.[0]).toContain("codex: budget backoff until");
		// And it still waits when the rule's other routes cannot take it either.
		expect(() =>
			routeLocalWork(
				{ executor: "codex" },
				testRoutingPolicy,
				{
					...available,
					"claude-code": { available: false },
					opencode: { available: false },
					devin: { available: false },
				},
				budgets,
				now,
			),
		).toThrow(LocalExecutorCapacityError);
	});
});
describe("budget observations", () => {
	it("projects Codex windows conservatively without carrying arbitrary fields", () => {
		const snapshot = parseBudgetSignal(
			{
				primary: { used_percent: 95, resets_at: 2000 },
				secondary: { used_percent: 30 },
				secret: "never retained",
			},
			1000,
		);
		expect(snapshot.remainingPercent).toBe(5);
		expect(snapshot.resetAt).toBe(2_000_000);
		expect(JSON.stringify(snapshot)).not.toContain("secret");
	});
	it("accepts Claude utilization and Devin session cap observations", () => {
		expect(
			parseBudgetSignal({
				five_hour: { utilization: 92, resets_at: "2026-10-22T00:00:00Z" },
			}).remainingPercent,
		).toBe(8);
		expect(
			parseBudgetSignal({ sessions_used: 9, session_limit: 10 })
				.remainingPercent,
		).toBe(10);
	});
	it("does not turn estimated cost into remaining credit", () => {
		const snapshot = parseBudgetSignal({ estimatedCostUsd: 1.25 });
		expect(snapshot.estimatedCostUsd).toBe(1.25);
		expect(snapshot.remainingPercent).toBeUndefined();
	});
	it("keeps each Codex window, plan and credit balance", () => {
		const snapshot = parseBudgetSignal(
			{
				limit_id: "codex",
				plan_type: "pro",
				primary: {
					used_percent: 96,
					window_minutes: 10080,
					resets_at: 1_800_000_000,
				},
				credits: { has_credits: true, unlimited: false, balance: "79.85" },
				secret: "never retained",
			},
			1000,
		);
		expect(snapshot.plan).toBe("pro");
		expect(snapshot.windows).toEqual([
			{ name: "Credits", detail: "79.85 left" },
			{
				name: "codex Weekly",
				usedPercent: 96,
				resetAt: 1_800_000_000_000,
				durationMinutes: 10080,
			},
		]);
		expect(snapshot.remainingPercent).toBe(4);
		expect(JSON.stringify(snapshot)).not.toContain("secret");
		expect(nearUsageLimit(snapshot)).toBe(true);
	});
	it("reads Claude's unified windows and per-model shares", () => {
		const snapshot = parseBudgetSignal(
			{
				status: "allowed",
				rateLimitType: "seven_day",
				resetsAt: 1_800_000_000,
				unifiedWindows: {
					five_hour: { utilization: 0.09, resetsAt: 1_799_000_000 },
					seven_day: { utilization: 0.96, resetsAt: 1_800_000_000 },
					seven_day_overage_included: {
						utilization: 0.5,
						resetsAt: 1_800_000_000,
					},
				},
			},
			1000,
		);
		expect(snapshot.remainingPercent).toBe(4);
		expect(snapshot.windows?.map((window) => window.name)).toEqual([
			"5-hour",
			"Weekly",
			"Weekly extra usage",
		]);
		expect(snapshot.windows?.[1]?.usedPercent).toBeCloseTo(96);
		expect(nearUsageLimit(snapshot)).toBe(true);
	});
	it("lets the measured window usage agree with remainingPercent, not a status warning", () => {
		// The incident snapshot: status allowed_warning forced 10% left while
		// the tool's own Weekly window said 50% used.
		const snapshot = parseBudgetSignal(
			{
				status: "allowed_warning",
				rateLimitType: "seven_day",
				unifiedWindows: {
					seven_day: { utilization: 0.5, resetsAt: 1_800_000_000 },
				},
			},
			1000,
		);
		expect(snapshot.remainingPercent).toBe(50);
		expect(snapshot.windows?.[0]?.usedPercent).toBeCloseTo(50);
		// A hard refusal still counts as fully spent when a window shows room.
		expect(
			parseBudgetSignal({
				status: "rejected",
				resetsAt: 1_800_000_000,
				unifiedWindows: {
					seven_day: { utilization: 0.5, resetsAt: 1_800_000_000 },
				},
			}).remainingPercent,
		).toBe(0);
	});
	it("describes plan, each limit with its reset and the tool's own note", () => {
		const snapshot = parseBudgetSignal(
			{
				limit_id: "codex",
				plan_type: "pro",
				primary: { used_percent: 42, window_minutes: 10080, resets_at: 0 },
				credits: { has_credits: true, unlimited: false, balance: "79.85" },
			},
			1000,
		);
		snapshot.note = "From session records.";
		snapshot.estimatedCostUsd = 1.25;
		const text = describeUsage(snapshot);
		expect(text).toContain("pro");
		expect(text).toContain("Credits: 79.85 left");
		expect(text).toContain("Weekly: 42% used");
		expect(text).toContain("cost $1.25 today");
		expect(text).toContain("From session records.");
		expect(nearUsageLimit(snapshot)).toBe(false);
		expect(describeUsage(undefined)).toBe("");
	});
	it("holds an exhausted quota until its stated clock reset", () => {
		const now = Date.parse("2026-12-08T08:00:00Z");
		const until = executorBackoff(
			"Your weekly usage quota has been exhausted; resets at 9pm",
			undefined,
			now,
		)!.backoffUntil!;
		expect(until - now).toBeGreaterThan(60 * 60_000);
	});
	it("holds a weekly limit refusal until its stated clock reset", () => {
		const now = Date.parse("2026-12-08T08:00:00Z");
		for (const message of [
			"Weekly limit reached, resets 9pm",
			"weekly quota reached, resets at 9pm",
		])
			expect(
				executorBackoff(message, undefined, now)!.backoffUntil! - now,
			).toBeGreaterThan(60 * 60_000);
	});
	it("prefers a measured route with headroom over an unmeasured one", () => {
		const now = 1_000_000;
		const budgets = {
			a: { source: "native", observedAt: now, remainingPercent: 80 },
		} as const;
		expect(
			balanceTools(
				["b", "a"],
				budgets,
				testRoutingPolicy,
				{ a: 3, b: 0 },
				now,
				true,
			).executor,
		).toBe("a");
		const fallback = balanceTools(
			["a", "b"],
			{ a: { ...budgets.a, remainingPercent: 0 } },
			testRoutingPolicy,
			{},
			now,
			true,
		);
		expect(fallback.executor).toBe("b");
		expect(fallback.reason).toContain("unmeasured route stands in");
	});
	it("backs off a provider whose quota is exhausted", () => {
		const message =
			"Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings to purchase on-demand usage or turn on auto-reload.";
		expect(
			executorBackoff(message, undefined, 1000)?.backoffUntil,
		).toBeGreaterThan(1000);
		expect(
			executorBackoff("All good, tests pass", undefined, 1000),
		).toBeUndefined();
	});

	it("backs off rate limits exponentially and honors retry-after", () => {
		expect(
			executorBackoff("429 rate limit; retry-after: 900", undefined, 1000)
				?.backoffUntil,
		).toBe(901000);
		const first = executorBackoff("usage limit reached", undefined, 1000)!;
		expect(
			executorBackoff("rate limit", first, 2000)!.backoffUntil,
		).toBeGreaterThan(first.backoffUntil!);
		expect(executorBackoff("file missing", undefined, 1000)).toBeUndefined();
	});
	it("treats sign-in refresh rejections as provider-auth failures without catching ordinary errors", () => {
		// Google ADC refresh after the person must reauthenticate.
		expect(
			isProviderAuthFailure(
				'{"type":"error","error":{"name":"APIError","data":{"message":"Failed to refresh the ADC token: invalid_grant (invalid_rapt). Reauthentication failed."}}}',
			),
		).toBe(true);
		expect(
			isProviderAuthFailure(
				"reauth related error (invalid_rapt): user must sign in again",
			),
		).toBe(true);
		expect(isProviderAuthFailure("401 Unauthorized")).toBe(true);
		expect(isProviderAuthFailure("APIError: file missing")).toBe(false);
		expect(isProviderAuthFailure("authorization needed")).toBe(false);
		expect(isProviderAuthFailure(undefined)).toBe(false);
	});
	it.each(["9".repeat(310), "10000000000000"])(
		"keeps a reportable, persistent cooldown for oversized retry-after %s",
		(retryAfter) => {
			const first = executorBackoff("429", undefined, 1000)!;
			const next = executorBackoff(
				`429 retry-after: ${retryAfter}`,
				first,
				2000,
			)!;
			expect(next.backoffUntil).toBe(122000);
			expect(new Date(next.backoffUntil!).toISOString()).toBe(
				"1970-01-01T00:02:02.000Z",
			);
			const persisted = JSON.parse(JSON.stringify(next));
			expect(persisted.backoffUntil).toBe(122000);
			expect(() =>
				routeLocalWork(
					{ executor: "codex", keepsTool: true },
					testRoutingPolicy,
					available,
					{ codex: persisted },
					2000,
				),
			).toThrow("No eligible");
		},
	);
});
describe("routing description", () => {
	it("names no tags, rule names, model ids or budget without a budget file", () => {
		const text = describeRoutingPolicy(testRoutingPolicy).join("\n");
		expect(text).not.toContain("“");
		expect(text).not.toContain("(");
		expect(text).not.toContain("hard");
		expect(text).not.toContain("mechanical");
		expect(text).not.toContain("security");
		expect(text).not.toContain("example");
		expect(text).not.toContain("out of budget");
	});
});
describe("resume recovery before admission", () => {
	it("resumes first and allocates fresh only for missing native state", async () => {
		const events: string[] = [];
		const result = await resumeThenFresh(
			async () => {
				events.push("resume");
				throw new Error("rollout not found");
			},
			async () => {
				events.push("fresh");
				return "new";
			},
		);
		expect(result).toBe("new");
		expect(events).toEqual(["resume", "fresh"]);
	});
	it("allocates fresh when the retained session is archived", async () => {
		const events: string[] = [];
		const result = await resumeThenFresh(
			async () => {
				events.push("resume");
				throw new Error(
					"session 019a1b2c is archived. Run `codex unarchive` to restore it.",
				);
			},
			async () => {
				events.push("fresh");
				return "new";
			},
		);
		expect(result).toBe("new");
		expect(events).toEqual(["resume", "fresh"]);
	});
	it("does not hide auth, rate-limit, or backend failures as a missing session", async () => {
		let fresh = false;
		await expect(
			resumeThenFresh(
				async () => {
					throw new Error("backend stopped");
				},
				async () => {
					fresh = true;
				},
			),
		).rejects.toThrow("backend stopped");
		expect(fresh).toBe(false);
	});
});

describe("a tool's own limit message", () => {
	it("backs off until the time the tool names", () => {
		const now = new Date(2026, 10, 22, 19, 0).getTime();
		const next = executorBackoff(
			'{"message":"You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 23rd, 2026 12:18 AM.","codexErrorInfo":"usageLimitExceeded"}',
			undefined,
			now,
		);
		expect(next?.backoffUntil).toBe(new Date(2026, 10, 23, 0, 18).getTime());
	});
});

describe("each tool's stated reset time", () => {
	const now = new Date(2026, 10, 22, 20, 0).getTime();
	it.each([
		[
			`Claude AI usage limit reached|${new Date(2026, 10, 22, 23, 0).getTime() / 1000}`,
			new Date(2026, 10, 22, 23, 0).getTime(),
		],
		[
			"5-hour limit reached ∙ resets 9pm",
			new Date(2026, 10, 22, 21, 0).getTime(),
		],
		[
			"You've hit your limit · resets 3:30 AM (Europe/Berlin)",
			new Date(2026, 10, 23, 3, 30).getTime(),
		],
		[
			"429 quota exceeded; resets at 2026-11-23T01:00:00Z",
			Date.parse("2026-11-23T01:00:00Z"),
		],
	])("reads %s", (message, expected) => {
		expect(statedResetAt(message, now)).toBe(expected);
	});
	it.each([
		[
			`Claude AI usage limit reached|${new Date(2026, 10, 22, 23, 0).getTime() / 1000}`,
			new Date(2026, 10, 22, 23, 0).getTime(),
		],
		[
			"429 quota exceeded; resets at 2026-11-23T01:00:00Z",
			Date.parse("2026-11-23T01:00:00Z"),
		],
	])("honors the exact reset %s states", (message, expected) => {
		expect(executorBackoff(message, undefined, now)?.backoffUntil).toBe(
			expected,
		);
	});
	it("caps one failure's guessed wait at the next window reset or about an hour", () => {
		// "resets 3:30 AM" names only a clock time; the day is a guess, so a
		// first failure waits about an hour rather than through the night.
		expect(
			executorBackoff(
				"You've hit your limit · resets 3:30 AM (Europe/Berlin)",
				undefined,
				now,
			)?.backoffUntil,
		).toBe(now + 60 * 60_000);
		// A stated clock time inside the cap still lands on it.
		expect(
			executorBackoff("5-hour limit reached ∙ resets 9pm", undefined, now)
				?.backoffUntil,
		).toBe(new Date(2026, 10, 22, 21, 0).getTime());
		// The soonest window reset the last reading reported shortens the
		// guessed wait further.
		expect(
			executorBackoff(
				"You've hit your limit · resets 3:30 AM (Europe/Berlin)",
				{
					observedAt: now,
					source: "native",
					windows: [
						{
							name: "5-hour",
							usedPercent: 100,
							resetAt: now + 20 * 60_000,
						},
					],
				},
				now,
			)?.backoffUntil,
		).toBe(now + 20 * 60_000);
	});
	it("honors the stated clock time once failures repeat", () => {
		const message = "You've hit your limit · resets 3:30 AM (Europe/Berlin)";
		const first = executorBackoff(message, undefined, now)!;
		expect(executorBackoff(message, first, now)?.backoffUntil).toBe(
			new Date(2026, 10, 23, 3, 30).getTime(),
		);
	});
	it("guesses a short doubling wait when no time is stated", () => {
		expect(
			executorBackoff("529 overloaded", undefined, now)?.backoffUntil,
		).toBe(now + 60_000);
	});
	it("includes the full UTC date and time in a backoff", () => {
		expect(backoffEta(Date.parse("2026-11-29T17:44:00+01:00"))).toBe(
			"2026-11-29T16:44:00.000Z",
		);
	});
});

it("ignores expired thread-host windows without hiding a zero-spend cap", () => {
	const now = 1_800_000_000_000;
	const policy = structuredClone(testRoutingPolicy);
	policy.rules = [
		{
			name: "Claude",
			tags: [],
			sizes: [],
			risks: [],
			routes: [{ executor: "thread-host", model: "claudeAgent/frontier" }],
		},
	];
	const route = (expiredName: string, headroom: number) => {
		const windows = [
			{ name: expiredName, usedPercent: 100, resetAt: now },
			{ name: "Weekly", usedPercent: 50, resetAt: now + 3_600_000 },
		];
		return routeLocalWork(
			{ executor: "thread-host", keepsTool: true },
			policy,
			{
				"thread-host": {
					available: true,
					threadHost: {
						environmentId: "build-mac",
						capabilities: [],
						providers: [
							{
								id: "claudeAgent",
								available: true,
								headroom: () => headroom,
								quota: () => ({
									source: "native",
									observedAt: now - 1000,
									windows,
								}),
							},
						],
					},
				},
			},
			{},
			now,
		);
	};
	expect(route("5-hour", 50)).toMatchObject({
		model: "claudeAgent/frontier",
		headroom: 50,
		pace: { ahead: false },
	});
	expect(() => route("Weekly Opus", 0)).toThrow("0% remaining");
});

it("routes around exhausted thread-host providers while honoring model-specific quota and machine needs", () => {
	const now = Date.parse("2026-01-01T12:00:00Z");
	const policy = routingPolicySchema.parse({
		version: 1,
		nearLimitPercent: 10,
		signalMaxAgeMs: 300_000,
		budgetFiles: {},
		rules: [
			{
				name: "complex and due soon",
				tags: [],
				sizes: [],
				risks: [],
				complexities: ["high"],
				priorities: ["urgent"],
				dueWithinMinutes: 60,
				routes: [
					{
						executor: "thread-host",
						model: "primary/frontier",
						capabilities: ["browser-use"],
					},
					{
						executor: "thread-host",
						model: "backup/frontier",
						capabilities: ["browser-use"],
						options: { effort: "high" },
					},
				],
			},
			{
				name: "routine",
				tags: [],
				sizes: [],
				risks: [],
				routes: [{ executor: "thread-host", model: "primary/light" }],
			},
		],
	});
	const probes = {
		"thread-host": {
			available: true,
			threadHost: {
				environmentId: "build-mac",
				capabilities: ["browser-use"],
				providers: [
					{
						id: "primary",
						available: true,
						headroom: (model: string) => (model === "frontier" ? 0 : 70),
					},
					{ id: "backup", available: true, headroom: () => undefined },
				],
			},
		},
	};
	const work = {
		executor: "thread-host",
		complexity: "high",
		priority: "urgent",
		deadline: new Date(now + 30 * 60_000).toISOString(),
		capabilities: ["browser-use", "thread-host-environment:build-mac"],
		requiresBrowser: true,
	};
	expect(routeLocalWork(work, policy, probes, {}, now)).toMatchObject({
		model: "backup/frontier",
		headroom: null,
		options: { effort: "high" },
	});
	expect(
		routeLocalWork(work, policy, probes, {}, now, {
			modelChoice: {
				model: "primary/light",
				options: { reasoningEffort: "low" },
			},
		}),
	).toMatchObject({
		model: "primary/light",
		headroom: 70,
		options: { reasoningEffort: "low" },
	});
	expect(
		routeLocalWork({ executor: "thread-host" }, policy, probes, {}, now),
	).toMatchObject({
		model: "primary/light",
		headroom: 70,
	});
	const backoff = {
		observedAt: now,
		source: "error" as const,
		backoffUntil: now + 60_000,
	};
	expect(() =>
		routeLocalWork(
			work,
			policy,
			probes,
			{
				"thread-host": {
					...backoff,
					backoffUntil: undefined,
					providerBackoffs: { backup: backoff },
				},
			},
			now,
		),
	).toThrow(LocalExecutorCapacityError);
	expect(() =>
		routeLocalWork(
			{ ...work, capabilities: ["thread-host-environment:other"] },
			policy,
			probes,
			{},
			now,
		),
	).toThrow("required runner capability");
});

describe("discovered thread-host providers", () => {
	const now = Date.parse("2026-01-01T00:00:00Z");
	const configured = routingPolicySchema.parse({
		...testRoutingPolicy,
		rules: [
			{
				name: "one provider configured",
				tags: [],
				sizes: [],
				risks: [],
				routes: [
					{
						executor: "thread-host",
						tier: "general",
						model: "opencode/azure/fictional-6",
					},
				],
			},
		],
		tools: {
			"thread-host": {
				strengths: "Fictional hosted coding",
				menu: [
					{
						difficulty: "general",
						model: "opencode/azure/fictional-6",
						unitCost: 0.4,
					},
				],
			},
		},
	});
	const providers = [
		{
			id: "opencode",
			driver: "opencode",
			available: true,
			models: [
				{ id: "azure/fictional-6" },
				{ id: "openrouter/fictional-6" },
				{ id: "openrouter/other-model" },
			],
			headroom: () => undefined,
		},
		{
			id: "codex",
			available: true,
			models: [{ id: "fictional-6" }],
			headroom: () => undefined,
		},
	];
	const policy = withDiscoveredThreadHostRoutes(configured, providers);
	const probes = {
		"thread-host": {
			available: true,
			threadHost: { environmentId: "test", capabilities: [], providers },
		},
	};

	it("offers a configured model through another provider of the same harness", () => {
		expect(policy.rules[0]!.routes.map((route) => route.model)).toEqual([
			"opencode/azure/fictional-6",
			"opencode/openrouter/fictional-6",
		]);
		// The copy keeps the tier but not the other provider's price.
		expect(policy.tools?.["thread-host"]?.menu?.[1]).toEqual({
			difficulty: "general",
			model: "opencode/openrouter/fictional-6",
		});
		expect(withDiscoveredThreadHostRoutes(policy, providers)).toEqual(policy);
	});

	it("moves Work to the other provider while one provider is backed off", () => {
		const backoff = {
			observedAt: now,
			source: "error" as const,
			backoffUntil: now + 60_000,
		};
		const route = routeLocalWork(
			{ executor: "thread-host" },
			policy,
			probes,
			{
				"thread-host": {
					observedAt: now,
					source: "native",
					providerBackoffs: { "opencode/azure": backoff },
				},
			},
			now,
		);
		expect(route).toMatchObject({
			model: "opencode/openrouter/fictional-6",
			providerCapacity: { provider: "opencode/openrouter" },
		});
		expect(route.skipped.join("; ")).toContain(
			"thread-host/opencode/azure: budget backoff",
		);
		// A sign-in backoff on the whole instance holds both providers.
		expect(() =>
			routeLocalWork(
				{ executor: "thread-host" },
				policy,
				probes,
				{
					"thread-host": {
						observedAt: now,
						source: "native",
						providerBackoffs: {
							opencode: { ...backoff, backoffKind: "auth" },
						},
					},
				},
				now,
			),
		).toThrow(LocalExecutorCapacityError);
	});
});

describe("discovered direct harness models", () => {
	const configured = routingPolicySchema.parse({
		...testRoutingPolicy,
		rules: [
			{
				name: "hosted model with direct harnesses",
				tags: [],
				sizes: [],
				risks: [],
				routes: [
					{
						executor: "thread-host",
						tier: "hard",
						model: "codex/fictional-6",
						options: { reasoningEffort: "high" },
					},
					{
						executor: "opencode",
						tier: "general",
						model: "azure/other-model",
						permission: { mode: "auto" },
					},
					{ executor: "devin", tier: "general" },
				],
			},
			{
				name: "no direct harness",
				tags: ["hosted-only"],
				sizes: [],
				risks: [],
				routes: [{ executor: "thread-host", model: "codex/fictional-6" }],
			},
		],
	});
	const opencode = [
		{ provider: "azure", models: ["other-model", "fictional-6"] },
		{ provider: "openrouter", models: ["openai/fictional-6", "other-model"] },
	];
	const devin = [{ provider: "devin", models: ["fictional-6", "swe-fiction"] }];
	const policy = withDiscoveredDirectRoutes(
		withDiscoveredDirectRoutes(configured, "opencode", opencode),
		"devin",
		devin,
	);

	it("offers each configured model through every provider of a harness the rule lists", () => {
		expect(
			policy.rules[0]!.routes.slice(3).map(({ executor, model, tier }) => ({
				executor,
				model,
				tier,
			})),
		).toEqual([
			{ executor: "opencode", model: "azure/fictional-6", tier: "hard" },
			{
				executor: "opencode",
				model: "openrouter/openai/fictional-6",
				tier: "hard",
			},
			{
				executor: "opencode",
				model: "openrouter/other-model",
				tier: "general",
			},
			{ executor: "devin", model: "fictional-6", tier: "hard" },
		]);
		// Copies keep the harness's own settings and stay valid routes.
		expect(policy.rules[0]!.routes[3]).toMatchObject({
			permission: { mode: "auto" },
		});
		expect(policy.rules[0]!.routes[3]).not.toHaveProperty("options");
		expect(routingPolicySchema.parse(policy)).toEqual(policy);
		expect(policy.rules[1]).toBe(configured.rules[1]);
		expect(withDiscoveredDirectRoutes(policy, "devin", devin)).toBe(policy);
	});

	it("offers only the owner menu's models through other providers when the harness has a menu", () => {
		const withMenu = routingPolicySchema.parse({
			...configured,
			tools: {
				opencode: {
					strengths: "Fictional direct coding",
					menu: [{ difficulty: "general", model: "azure/other-model" }],
				},
			},
		});
		const discovered = withDiscoveredDirectRoutes(
			withMenu,
			"opencode",
			opencode,
		);
		expect(
			discovered.rules[0]!.routes.slice(3).map((route) => route.model),
		).toEqual(["openrouter/other-model"]);
		expect(
			discovered.tools?.opencode?.menu?.map((choice) => choice.model),
		).toEqual(["azure/other-model", "openrouter/other-model"]);
	});

	it("keeps a legacy single OpenCode model pin", () => {
		const pinned = { ...configured, opencodeModel: "azure/other-model" };
		expect(withDiscoveredDirectRoutes(pinned, "opencode", opencode)).toBe(
			pinned,
		);
	});
});

describe("startup-credit routing", () => {
	const now = Date.parse("2026-01-01T00:00:00Z");
	const policy = routingPolicySchema.parse({
		...testRoutingPolicy,
		startupCredits: {
			"thread-host/azure": { balanceUsd: 100, expiresAt: "2026-01-11" },
			"thread-host/vertex": { balanceUsd: 100, expiresAt: "2026-01-06" },
		},
		rules: [
			{
				name: "credit-backed routes",
				tags: [],
				sizes: [],
				risks: [],
				routes: [
					{ executor: "thread-host", tier: "general", model: "azure/frontier" },
					{
						executor: "thread-host",
						tier: "general",
						model: "vertex/frontier",
					},
				],
			},
		],
	});
	const probes = {
		"thread-host": {
			available: true,
			threadHost: {
				environmentId: "test",
				capabilities: [],
				providers: ["azure", "vertex"].map((id) => ({
					id,
					available: true,
					headroom: () => undefined,
				})),
			},
		},
	};
	const creditDailySpendUsd = new Map([
		["thread-host/azure", 15],
		["thread-host/vertex", 15],
	]);
	const work = { executor: "thread-host", complexity: "medium" };

	it("prefers the provider whose daily spend fits its expiry, independent of weekly quotas", () => {
		expect(
			routeLocalWork(work, policy, probes, {}, now, { creditDailySpendUsd }),
		).toMatchObject({
			model: "vertex/frontier",
			pace: undefined,
			creditPace: { dailySpendUsd: 15, targetDailyUsd: 20, ahead: false },
			reason: expect.stringContaining("within its startup-credit pace"),
		});
		const updated = structuredClone(policy);
		updated.startupCredits!["thread-host/vertex"]!.balanceUsd = 50;
		expect(
			routeLocalWork(work, updated, probes, {}, now, { creditDailySpendUsd }),
		).toMatchObject({ model: "azure/frontier", creditPace: { ahead: true } });
	});

	it("keeps exact model requirements when spend runs ahead, but skips expired or exhausted credits", () => {
		const required = {
			...work,
			required: { executor: "thread-host", model: "azure/frontier" },
		};
		expect(
			routeLocalWork(required, policy, probes, {}, now, {
				creditDailySpendUsd,
			}),
		).toMatchObject({ model: "azure/frontier" });
		const expired = structuredClone(policy);
		expired.startupCredits!["thread-host/azure"]!.expiresAt = "2026-01-01";
		expect(routeLocalWork(work, expired, probes, {}, now)).toMatchObject({
			model: "vertex/frontier",
			skipped: [expect.stringContaining("startup credits expired")],
		});
		expired.startupCredits!["thread-host/vertex"]!.balanceUsd = 0;
		expect(() => routeLocalWork(work, expired, probes, {}, now)).toThrow(
			"thread-host/vertex: startup credits are exhausted",
		);
	});
});

it("uses the exact tier and effort chosen for unlabeled multi-provider Work", () => {
	const now = Date.parse("2026-01-01T12:00:00Z");
	const route = (tier: string, model: string, effort: string) => ({
		executor: "thread-host",
		tier,
		model,
		options: { reasoningEffort: effort },
	});
	const policy = routingPolicySchema.parse({
		version: 1,
		nearLimitPercent: 10,
		signalMaxAgeMs: 300_000,
		budgetFiles: {},
		rules: [
			{
				name: "tiered",
				tags: [],
				sizes: [],
				risks: [],
				routes: [
					route("mechanical", "primary/one", "low"),
					route("general", "primary/two", "medium"),
					route("hard", "primary/two", "high"),
				],
			},
		],
	});
	const probes = {
		"thread-host": {
			available: true,
			threadHost: {
				environmentId: "build-mac",
				capabilities: [],
				providers: [{ id: "primary", available: true, headroom: () => 80 }],
			},
		},
	};
	const unlabeled = { executor: "thread-host", id: "work-1" };
	const pick = (
		difficulty: "mechanical" | "hard",
		model: string,
		reasoningEffort: "low" | "high",
	) =>
		routeLocalWork(unlabeled, policy, probes, {}, now, {
			modelChoice: { difficulty, model, options: { reasoningEffort } },
		});
	// One model at two tiers with different effort: the pick's tier decides.
	expect(pick("hard", "primary/two", "high")).toMatchObject({
		tier: "hard",
		options: { reasoningEffort: "high" },
	});
	expect(pick("mechanical", "primary/one", "low")).toMatchObject({
		tier: "mechanical",
	});
	expect(() => pick("hard", "primary/two", "low")).toThrow(
		"No eligible local executor",
	);
});

it("routes a menu's Bedrock choice for a model the rule lists through another provider", () => {
	const now = Date.parse("2026-01-01T12:00:00Z");
	const bedrockOpus = "opencode/amazon-bedrock/us.anthropic.claude-opus-5-5";
	const bedrockHaiku = "opencode/amazon-bedrock/us.anthropic.claude-haiku-5-5";
	const policy = routingPolicySchema.parse({
		version: 1,
		nearLimitPercent: 10,
		signalMaxAgeMs: 300_000,
		budgetFiles: {},
		rules: [
			{
				name: "hard",
				tags: ["security"],
				sizes: [],
				risks: [],
				routes: [
					{
						executor: "thread-host",
						tier: "hard",
						model: "claudeAgent/claude-opus-5-5",
						options: { effort: "high" },
					},
				],
			},
		],
		tools: {
			"thread-host": {
				strengths: "Picks a model per task",
				examples: [],
				menu: [
					{ difficulty: "mechanical", model: bedrockHaiku },
					{ difficulty: "hard", model: bedrockOpus },
				],
			},
		},
	});
	const probes = {
		"thread-host": {
			available: true,
			threadHost: {
				environmentId: "build-mac",
				capabilities: [],
				providers: [{ id: "opencode", available: true, headroom: () => 80 }],
			},
		},
	};
	const work = { executor: "thread-host", id: "work-1", tags: ["security"] };
	const pick = (difficulty: "mechanical" | "hard", model: string) =>
		routeLocalWork(work, policy, probes, {}, now, {
			modelChoice: { difficulty, model },
		});
	// The rule lists Claude Opus at hard; Bedrock serves the same model.
	expect(pick("hard", bedrockOpus)).toMatchObject({
		model: bedrockOpus,
		tier: "hard",
		options: undefined,
	});
	// The rule lists no Haiku, so its Bedrock copy stays off this Work.
	expect(() => pick("mechanical", bedrockHaiku)).toThrow(
		"No eligible local executor",
	);
});

it("runs Work pinned to a local model only on a machine serving it", () => {
	const policy = routingPolicySchema.parse({
		version: 1,
		nearLimitPercent: 10,
		signalMaxAgeMs: 300_000,
		budgetFiles: {},
		rules: [
			{
				name: "tiered",
				tags: [],
				sizes: [],
				risks: [],
				routes: [
					{
						executor: "thread-host",
						tier: "general",
						model: "opencode/azure/a",
					},
				],
			},
		],
	});
	const probes = {
		"thread-host": {
			available: true,
			threadHost: {
				environmentId: "mac",
				capabilities: [],
				providers: [
					{ id: "opencode", available: true, headroom: () => undefined },
				],
			},
		},
	};
	const work = {
		executor: "thread-host",
		id: "work-1",
		required: { executor: "thread-host", model: "lmstudio/smollm2" },
	};
	const servers = (enabled: boolean, models: string[]) => ({
		localModels: new Map([["opencode/lmstudio", { enabled, models }]]),
	});
	expect(
		routeLocalWork(work, policy, probes, {}, 0, servers(true, ["smollm2"])),
	).toMatchObject({
		executor: "thread-host",
		model: "opencode/lmstudio/smollm2",
	});
	for (const [enabled, models, reason] of [
		[true, [], "smollm2 is not running on this machine"],
		[false, ["smollm2"], "switched off for the organization"],
	] as const) {
		const route = () =>
			routeLocalWork(
				work,
				policy,
				probes,
				{},
				0,
				servers(enabled, [...models]),
			);
		expect(route).toThrow(LocalExecutorCapacityError);
		expect(route).toThrow(reason);
	}
	const small = () =>
		routeLocalWork(work, policy, probes, {}, 0, {
			localModels: new Map([
				[
					"opencode/lmstudio",
					{
						enabled: true,
						models: ["smollm2"],
						contexts: new Map([["smollm2", 8192]]),
					},
				],
			]),
		});
	expect(small).toThrow(LocalExecutorCapacityError);
	expect(small).toThrow("loaded context of 8,192 tokens is too small");
});

it("routes a thread-host pin to another harness's model instead of the rule's own route", () => {
	const policy = routingPolicySchema.parse({
		version: 1,
		nearLimitPercent: 10,
		signalMaxAgeMs: 300_000,
		budgetFiles: {},
		rules: [
			{
				name: "plain",
				tags: [],
				sizes: [],
				risks: [],
				routes: [
					{ executor: "thread-host", model: "claudeAgent/claude-sonnet-5-5" },
				],
			},
		],
	});
	const probes = {
		"thread-host": {
			available: true,
			threadHost: {
				environmentId: "mac",
				capabilities: [],
				providers: [
					{ id: "opencode", available: true, headroom: () => undefined },
				],
			},
		},
	};
	expect(
		routeLocalWork(
			{
				executor: "thread-host",
				id: "work-1",
				required: {
					executor: "thread-host",
					model: "opencode/lmstudio/qwen/qwen3-4b-2507",
				},
			},
			policy,
			probes,
			{},
			0,
		),
	).toMatchObject({
		executor: "thread-host",
		model: "opencode/lmstudio/qwen/qwen3-4b-2507",
	});
});
