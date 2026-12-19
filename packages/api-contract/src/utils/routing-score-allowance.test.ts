import { describe, expect, it } from "vite-plus/test";
import { creditPoolReading } from "./credit-pool-pacing";
import { routeLabel, type ChoiceAllowance } from "./routing-allowance";
import { explainRoutingDecision } from "./routing-diagnostic";
import { pickRoute } from "./routing-score";
import type { ScoringChoice, ScoringOutcome } from "./routing-score-types";

const window = (
	name: string,
	state: ChoiceAllowance["windows"][number]["state"],
	todaySharePercent = 10,
	forecastTodayPercent = 5,
) => ({
	window: name,
	state,
	todaySharePercent,
	forecastTodayPercent,
	modelSpecific: name.includes(" · "),
});

const plan = (
	state: ChoiceAllowance["state"],
	windows: ChoiceAllowance["windows"] = [window("Weekly", "within_pace")],
): ChoiceAllowance => ({
	subscription: true,
	plan: "claudeAgent",
	state,
	summary: `Weekly ${state}`,
	windows: state === "stale" || state === "missing" ? [] : windows,
});

const unreported: ChoiceAllowance = {
	subscription: false,
	state: null,
	summary: null,
	windows: [],
};
const credits = (balanceUsd = 500): ChoiceAllowance => ({
	subscription: false,
	state: "credits_available",
	summary: `Credits $${balanceUsd} left`,
	windows: [],
	credits: { balanceUsd, dailySpendUsd: 0 },
});

const bedrock = (allowance = credits()): ScoringChoice => ({
	key: "bedrock-opus",
	tool: "t3",
	model: "opencode/amazon-bedrock/us.anthropic.claude-opus-5-5",
	effort: null,
	unitCost: 1.06,
	allowance,
});
const azure = (allowance = credits()): ScoringChoice => ({
	key: "azure-astra",
	tool: "t3",
	model: "opencode/azure/gpt-6.2-astra",
	effort: null,
	unitCost: 4.05,
	allowance,
});
const opus = (allowance: ChoiceAllowance): ScoringChoice => ({
	key: "plan-opus",
	tool: "t3",
	model: "claudeAgent/claude-opus-5-5",
	effort: "high",
	unitCost: 0.04,
	allowance,
});
const fable = (allowance: ChoiceAllowance): ScoringChoice => ({
	key: "plan-fable",
	tool: "t3",
	model: "claudeAgent/claude-fable-5-2",
	effort: "high",
	unitCost: 0.04,
	allowance,
});

const outcome = (
	model: string,
	successes: number,
	timing?: { wallTimeMs: number; timedAttempts: number },
): ScoringOutcome => ({
	tool: "t3",
	model,
	effort: model.startsWith("claudeAgent") ? "high" : null,
	attempts: 40,
	successes,
	weightedAttempts: 40,
	weightedSuccesses: successes,
	costMicros: 0,
	pricedAttempts: 0,
	...timing,
});

function choose(
	choices: ScoringChoice[],
	outcomes: ScoringOutcome[] = [],
	extra: Partial<Parameters<typeof pickRoute>[0]> = {},
) {
	return pickRoute({
		choices,
		allowancePacing: true,
		outcomes,
		providers: {},
		seed: "work",
		// Share limits are traffic quotas; allowance pacing ignores them.
		recentPicks: new Map([["model:claude-opus-5-5", 90]]),
		...extra,
	});
}

describe("allowance pacing", () => {
	it("keeps an organization-wide route switch-off in an owner or project profile", () => {
		const route = { tool: "t3", model: null, effort: null };
		const pick = choose([azure()], [], {
			profile: { defaultRoute: route, routes: [{ ...route, enabled: true }] },
			organizationProfile: {
				defaultRoute: null,
				routes: [{ ...route, enabled: false }],
			},
		});
		expect(pick.chosen).toBeNull();
		expect(pick.summary).toContain("Disabled by routing profile");
	});

	it("prefers credits projected to last without treating short runway as a hard hold", () => {
		const now = Date.parse("2026-12-16T12:00:00Z");
		const pool = {
			originalUsd: 100,
			expiresAt: "2026-12-31T00:00:00Z",
			balance: { asOf: "2026-12-16T06:00:00Z", remainingUsd: 100 },
		};
		const bedrockRoute = {
			...bedrock(),
			creditPool: creditPoolReading("bedrock", "Bedrock", pool, now, {
				sinceBalanceUsd: 25,
				inWindowUsd: 0,
			}),
		};
		const azureRoute = {
			...azure(),
			creditPool: creditPoolReading("azure", "Azure", pool, now, {
				sinceBalanceUsd: 0,
				inWindowUsd: 0,
			}),
		};
		expect(choose([bedrockRoute, azureRoute], [], { now }).chosen).toBe(
			"azure-astra",
		);
		const only = choose([bedrockRoute], [], { now });
		expect(only.chosen).toBe("bedrock-opus");
		expect(only.summary).toContain(
			"about 18.0 hours at the recorded spend rate",
		);
	});

	it("breaks equal measured choices using reported runner load", () => {
		const routes = [
			{ ...bedrock(), runnerLoad: 4 },
			{ ...azure(), unitCost: 1.06, runnerLoad: 1 },
		];
		const score = choose(routes);
		expect(score.chosen).toBe("azure-astra");
		expect(score.summary).toContain("This runner reports 1 running or waiting");
		const preferred = choose(routes, [], {
			profile: {
				defaultRoute: { tool: "t3", model: bedrock().model, effort: null },
				routes: [],
			},
		});
		expect(preferred.chosen).toBe("bedrock-opus");
		expect(preferred.summary).toContain(
			"Matches this Work's configured default route",
		);
	});

	it("uses subscription allowance within today's pace before credits listed first", () => {
		const score = choose([bedrock(), azure(), opus(plan("within_pace"))]);
		expect(score.chosen).toBe("plan-opus");
		expect(score.summary).toContain(
			"its subscription allowance is within today's forecast pace",
		);
		expect(score.subscriptionHeadroomSkipped).toBeUndefined();
	});

	it("sends a spike ahead of pace to the cheaper route with verified credits", () => {
		const score = choose([azure(), bedrock(), opus(plan("ahead_of_pace"))]);
		expect(score.chosen).toBe("bedrock-opus");
		expect(score.summary).toContain("whose balance covers this run");
		expect(score.summary).toContain("ahead of pace");
	});

	it("keeps the uncalibrated leader with fresh credits comparable against a legacy +0.9 boost", () => {
		const at = "2026-12-19T03:00:00.000Z";
		const now = Date.parse(at);
		const bedrockRoute = {
			...bedrock(unreported),
			model: "opencode/amazon-bedrock/us.anthropic.claude-sonnet-5-5",
			creditPool: creditPoolReading(
				"bedrock",
				"Bedrock",
				{
					originalUsd: 4000,
					expiresAt: "2026-12-31T00:00:00.000Z",
					balance: { asOf: at, remainingUsd: 3753.94 },
				},
				now,
				{ sinceBalanceUsd: 0, inWindowUsd: 0 },
			),
		};
		const azureRoute = { ...azure(), model: "opencode/azure/gpt-6.2-sol" };
		const score = choose(
			[azureRoute, bedrockRoute],
			[outcome(bedrockRoute.model, 32), outcome(azureRoute.model, 31)],
			{ now, calibration: new Map([[routeLabel(azureRoute), 0.9]]) },
		);
		const diagnostic = explainRoutingDecision({
			at,
			reason: null,
			detail: { chosenKey: score.chosen, scoring: score },
			revision: undefined,
		});
		expect(diagnostic.routes).toMatchObject([
			{ key: azureRoute.key, scoreRank: 1, calibrationOffset: 0.05 },
			{
				key: bedrockRoute.key,
				uncalibratedRank: 1,
				comparable: true,
				balance: { freshness: "fresh", remainingUsd: 3753.94 },
			},
		]);
		expect(score.chosen).toBe(bedrockRoute.key);
	});

	it("does not treat an unreported or short credit balance as overflow", () => {
		for (const allowance of [unreported, credits(0.5)]) {
			const score = choose([bedrock(allowance), opus(plan("ahead_of_pace"))]);
			expect(score.chosen).toBe("plan-opus");
			expect(score.summary).toContain(
				"uses subscription allowance ahead of pace",
			);
		}
		const spent = credits(5);
		spent.credits!.dailySpendUsd = 4.5;
		expect(choose([bedrock(spent), opus(plan("ahead_of_pace"))]).chosen).toBe(
			"plan-opus",
		);
		// An available provider credit pool is a verified balance too.
		const pooled = {
			...bedrock(unreported),
			creditPool: {
				id: "bedrock-pool",
				name: "Bedrock credits",
				asOf: new Date().toISOString(),
				expiresAt: "2027-06-30T00:00:00.000Z",
				originalUsd: 1000,
				remainingUsd: 400,
				windowSpentUsd: null,
				windowElapsed: null,
				constraint: "available" as const,
			},
		};
		expect(choose([pooled, opus(plan("ahead_of_pace"))]).chosen).toBe(
			"bedrock-opus",
		);
	});

	it("does not count a stale or missing reading as spare allowance", () => {
		for (const state of ["stale", "missing"] as const) {
			const score = choose([opus(plan(state)), bedrock()]);
			expect(score.chosen).toBe("bedrock-opus");
			expect(
				score.choices.find((choice) => choice.key === "plan-opus")?.allowance
					?.state,
			).toBe(state);
		}
	});

	it("prefers allowance that would expire at reset", () => {
		const score = choose([
			opus(plan("within_pace")),
			{ ...fable(plan("expiring")), key: "plan-expiring" },
		]);
		expect(score.chosen).toBe("plan-expiring");
		expect(score.summary).toContain("would otherwise expire unused");
	});

	it("spends Fable's own window on hard Work and keeps it from routine Work", () => {
		const shared = window("Weekly", "within_pace", 10, 6);
		const menu = [
			fable(
				plan("within_pace", [
					shared,
					window("Weekly · Fable", "within_pace", 22, 1),
				]),
			),
			bedrock(),
			opus(plan("within_pace", [shared])),
		];
		const hard = choose(menu, [], { hardWork: true });
		expect(hard.chosen).toBe("plan-fable");
		expect(hard.summary).toContain("headroom for this hard Work");
		const routine = choose(menu);
		expect(routine.chosen).toBe("plan-opus");
		expect(routine.summary).toContain("own window kept for hard Work");
	});

	it("moves off Fable when its own window runs ahead of pace", () => {
		const shared = window("Weekly", "within_pace", 10, 6);
		const score = choose(
			[
				bedrock(),
				fable(
					plan("ahead_of_pace", [
						shared,
						window("Weekly · Fable", "ahead_of_pace", 2, 9),
					]),
				),
				opus(plan("within_pace", [shared])),
			],
			[],
			{ hardWork: true },
		);
		expect(score.chosen).toBe("plan-opus");
	});

	it("takes the faster credit route when its cost is close to the cheapest", () => {
		const slow = { ...bedrock(), key: "bedrock-slow", unitCost: 1.0 };
		const fast = {
			...bedrock(),
			key: "bedrock-fast",
			model: "opencode/amazon-bedrock-eu/us.anthropic.claude-opus-5-5",
			unitCost: 1.15,
		};
		const outcomes = [
			outcome(slow.model!, 30, {
				wallTimeMs: 40 * 1_800_000,
				timedAttempts: 40,
			}),
			outcome(fast.model!, 30, { wallTimeMs: 40 * 600_000, timedAttempts: 40 }),
		];
		const score = choose([slow, fast, opus(plan("ahead_of_pace"))], outcomes);
		expect(score.chosen).toBe("bedrock-fast");
		expect(score.summary).toContain("Measured runs take about 10 min");
		expect(
			score.choices.find((choice) => choice.key === "bedrock-slow")
				?.expectedDurationMs,
		).toBe(1_800_000);
		// Twice the price is not a close cost, however fast.
		const pricey = { ...fast, unitCost: 2.5 };
		expect(choose([slow, pricey], outcomes).chosen).toBe("bedrock-slow");
	});

	it("reports headroom on a clearly weaker subscription route apart from avoidable credit use", () => {
		const score = choose(
			[opus(plan("within_pace")), bedrock()],
			[
				outcome("opencode/amazon-bedrock/us.anthropic.claude-opus-5-5", 36),
				outcome("claudeAgent/claude-opus-5-5", 20),
			],
		);
		expect(score.chosen).toBe("bedrock-opus");
		expect(score.summary).toContain("expected success, below");
		expect(score.subscriptionHeadroomSkipped).toBeUndefined();
		expect(score.subscriptionHeadroomBelowMargin).toEqual([
			"claudeAgent Weekly",
		]);
	});

	it("paces allowance among the routes of an escalation step", () => {
		const step = [
			{ tool: "t3", model: bedrock().model, effort: null },
			{ tool: "t3", model: opus(plan("within_pace")).model, effort: "high" },
		];
		const profile = {
			defaultRoute: null,
			routes: [],
			escalationLadder: {
				steps: [step, [{ tool: "t3", model: azure().model, effort: null }]],
			},
		};
		// The plan route's share costs more per run, so a cost-only step would take Bedrock.
		const menu = (state: ChoiceAllowance["state"]) => [
			bedrock(),
			azure(),
			{ ...opus(plan(state)), unitCost: 2 },
		];
		const within = choose(menu("within_pace"), [], {
			profile,
			escalation: { hard: false },
		});
		expect(within.chosen).toBe("plan-opus");
		expect(within.summary).toContain("Escalation step 1 of 2");
		expect(within.summary).toContain("within today's forecast pace");
		expect(
			within.choices.find((choice) => choice.key === "bedrock-opus")?.allowance
				?.state,
		).toBe("credits_available");
		const ahead = choose(menu("ahead_of_pace"), [], {
			profile,
			escalation: { hard: false },
		});
		expect(ahead.chosen).toBe("bedrock-opus");
	});
});
