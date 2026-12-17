import { describe, expect, it } from "vite-plus/test";
import {
	type ChoiceAllowance,
	pickRoute,
	type ScoringChoice,
	type ScoringOutcome,
} from "./routing-score";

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

const credits: ChoiceAllowance = {
	subscription: false,
	state: null,
	summary: null,
	windows: [],
};

const bedrock = (allowance = credits): ScoringChoice => ({
	key: "bedrock-opus",
	tool: "t3",
	model: "opencode/amazon-bedrock/us.anthropic.claude-opus-5-5",
	effort: null,
	unitCost: 1.06,
	allowance,
});
const azure: ScoringChoice = {
	key: "azure-astra",
	tool: "t3",
	model: "opencode/azure/gpt-6.2-astra",
	effort: null,
	unitCost: 4.05,
	allowance: credits,
};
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

function choose(choices: ScoringChoice[], outcomes: ScoringOutcome[] = []) {
	return pickRoute({
		choices,
		allowancePacing: true,
		outcomes,
		providers: {},
		seed: "work",
		// Share limits are traffic quotas; allowance pacing ignores them.
		recentPicks: new Map([["model:claude-opus-5-5", 90]]),
	});
}

describe("allowance pacing", () => {
	it("uses subscription allowance within today's pace before credits listed first", () => {
		const score = choose([bedrock(), azure, opus(plan("within_pace"))]);
		expect(score.chosen).toBe("plan-opus");
		expect(score.summary).toContain(
			"its subscription allowance is within today's forecast pace",
		);
		expect(score.subscriptionHeadroomSkipped).toBeUndefined();
	});

	it("sends a spike ahead of pace to the cheaper credit route", () => {
		const score = choose([azure, bedrock(), opus(plan("ahead_of_pace"))]);
		expect(score.chosen).toBe("bedrock-opus");
		expect(score.summary).toContain("so it uses credits");
		expect(score.summary).toContain("ahead of pace");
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

	it("routes suitable hard Work to Fable while its own and the standard windows have headroom", () => {
		const shared = window("Weekly", "within_pace", 10, 6);
		const score = choose([
			bedrock(),
			opus(plan("within_pace", [shared])),
			fable(
				plan("within_pace", [
					shared,
					window("Weekly · Fable", "within_pace", 22, 1),
				]),
			),
		]);
		expect(score.chosen).toBe("plan-fable");
	});

	it("moves off Fable when its own window runs ahead of pace", () => {
		const shared = window("Weekly", "within_pace", 10, 6);
		const score = choose([
			bedrock(),
			fable(
				plan("ahead_of_pace", [
					shared,
					window("Weekly · Fable", "ahead_of_pace", 2, 9),
				]),
			),
			opus(plan("within_pace", [shared])),
		]);
		expect(score.chosen).toBe("plan-opus");
	});

	it("keeps a clearly better credit route and reports the skipped subscription headroom", () => {
		const outcome = (model: string, successes: number) => ({
			tool: "t3",
			model,
			effort: model.startsWith("claudeAgent") ? "high" : null,
			attempts: 40,
			successes,
			weightedAttempts: 40,
			weightedSuccesses: successes,
			costMicros: 0,
			pricedAttempts: 0,
		});
		const score = choose(
			[opus(plan("within_pace")), bedrock()],
			[
				outcome("opencode/amazon-bedrock/us.anthropic.claude-opus-5-5", 36),
				outcome("claudeAgent/claude-opus-5-5", 20),
			],
		);
		expect(score.chosen).toBe("bedrock-opus");
		expect(score.summary).toContain("expected success, below");
		expect(score.subscriptionHeadroomSkipped).toEqual(["claudeAgent Weekly"]);
	});
});
