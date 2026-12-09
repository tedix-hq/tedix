import { describe, expect, it } from "vite-plus/test";
import {
	pickRoute,
	type ScoringChoice,
	type ScoringOutcome,
} from "./routing-score";
import { platformRunnerPolicy } from "../schemas/runner-policy";

const providers = platformRunnerPolicy.providers!;

const cheap: ScoringChoice = {
	key: "cheap",
	tool: "codex",
	model: "gpt-mini",
	effort: "medium",
};
const strong: ScoringChoice = {
	key: "strong",
	tool: "claude-code",
	model: "opus",
	effort: "high",
};
const outcome = (
	choice: ScoringChoice,
	attempts: number,
	successes: number,
	costUsd: number,
): ScoringOutcome => ({
	tool: choice.tool,
	model: choice.model,
	effort: choice.effort,
	attempts,
	successes,
	costMicros: costUsd * attempts * 1_000_000,
	pricedAttempts: attempts,
});

describe("pickRoute", () => {
	it("picks the best measured rate, and the cheaper route on a tie", () => {
		expect(
			pickRoute({
				providers,
				choices: [cheap, strong],
				outcomes: [outcome(cheap, 40, 30, 0.2), outcome(strong, 40, 33, 3)],
			}),
		).toMatchObject({
			basis: "best_measured",
			chosen: "strong",
			summary:
				"best measured: claude-code opus high, 83% of 40 similar results",
		});
		expect(
			pickRoute({
				providers,
				choices: [strong, cheap],
				outcomes: [outcome(cheap, 10, 8, 0.2), outcome(strong, 5, 4, 3)],
			}).chosen,
		).toBe("cheap");
	});

	it("uses the default route until some route has 5 results", () => {
		const outcomes = [outcome(strong, 4, 4, 3), outcome(cheap, 4, 0, 0.2)];
		const profile = {
			defaultRoute: { tool: "codex", model: null, effort: null },
			routes: [],
		};
		expect(
			pickRoute({
				providers,
				choices: [strong, cheap],
				outcomes,
				profile,
			}),
		).toEqual(
			expect.objectContaining({
				basis: "default_route",
				chosen: "cheap",
				summary:
					"default route: codex gpt-mini medium, fewer than 5 results on every route",
			}),
		);
		expect(
			pickRoute({
				providers,
				choices: [strong, cheap],
				outcomes,
				profile: { ...profile, routes: [{ ...cheap, enabled: false }] },
			}),
		).toMatchObject({
			chosen: "strong",
			choices: [{ key: "strong" }],
			summary:
				"default route: claude-code opus high (first offered route; codex cannot run now), fewer than 5 results on every route",
		});
	});

	it("keeps provider routes apart and pools results whose provider is unknown", () => {
		const azure: ScoringChoice = {
			key: "azure",
			tool: "thread-host",
			model: "opencode/azure/gpt-6",
			effort: "high",
			provider: "opencode/azure",
		};
		const openai: ScoringChoice = {
			...azure,
			key: "openai",
			model: "codex/gpt-6",
			provider: "codex",
		};
		const score = pickRoute({
			providers,
			choices: [azure, openai],
			outcomes: [
				{ ...outcome(azure, 6, 1, 0), model: "azure/gpt-6" },
				{ ...outcome(openai, 6, 5, 0), model: "gpt-6" },
			],
		});
		expect(score.chosen).toBe("openai");
		expect(score.choices.map((choice) => choice.attempts)).toEqual([12, 6]);
		// Two instances serving one model stay apart by their recorded key.
		const team: ScoringChoice = {
			...azure,
			key: "team",
			model: "opencode-team/azure/gpt-6",
			provider: "opencode-team/azure",
		};
		const instances = pickRoute({
			providers,
			choices: [
				{ ...azure, provider: undefined },
				{ ...team, provider: "opencode-team" },
			],
			outcomes: [
				{
					...outcome(azure, 6, 6, 0),
					model: "azure/gpt-6",
					provider: "opencode/azure",
				},
				{
					...outcome(team, 6, 0, 0),
					model: "azure/gpt-6",
					provider: "opencode-team/azure",
				},
			],
		});
		expect(instances.choices.map((choice) => choice.successRate)).toEqual([
			1, 0,
		]);
	});
});
