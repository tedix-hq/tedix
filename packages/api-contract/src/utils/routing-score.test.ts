import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_ROUTING_PROFILE } from "./routing-profile";
import {
	type ScoringChoice,
	type ScoringOutcome,
	scoreRoutingChoices,
} from "./routing-score";

const adaptive = { mode: "adaptive" as const, economySuccessFloor: 0.8 };
const cheap: ScoringChoice = {
	key: "cheap",
	tool: "devin",
	model: "swe",
	effort: "model-default",
	frontier: false,
	difficulty: "general",
};
const strong: ScoringChoice = {
	key: "strong",
	tool: "claude-code",
	model: "opus",
	effort: "high",
	frontier: true,
	difficulty: "hard",
};
const outcome = (
	choice: ScoringChoice,
	attempts: number,
	verified: number,
	costUsd: number,
): ScoringOutcome => ({
	tool: choice.tool,
	model: choice.model,
	effort: choice.effort,
	attempts,
	weightedAttempts: attempts,
	weightedVerified: verified,
	costMicros: costUsd * attempts * 1_000_000,
	pricedAttempts: attempts,
});

describe("scoreRoutingChoices", () => {
	it("gives routine Work the cheapest choice that clears its bar", () => {
		const score = scoreRoutingChoices({
			choices: [cheap, strong],
			similar: [outcome(cheap, 20, 18, 0.2), outcome(strong, 20, 19, 3)],
			sameKind: null,
			mode: adaptive,
			priority: "normal",
			risk: "low",
		});
		expect(score).toMatchObject({
			importance: "routine",
			bar: 0.7,
			chosen: "cheap",
			fallback: null,
		});
		expect(score.summary).toContain("clears the 70% bar");
		expect(score.summary).toContain("$0.20 per attempt");
	});

	it("weighs a measured owner interruption against the cost of a stronger route", () => {
		const input = {
			choices: [cheap, strong],
			similar: [
				{ ...outcome(cheap, 20, 17, 0), personAskAttempts: 3 },
				outcome(strong, 20, 18, 0.5),
			],
			sameKind: null,
			mode: adaptive,
		};
		expect(scoreRoutingChoices(input).chosen).toBe("cheap");
		const priced = scoreRoutingChoices({
			...input,
			profile: { ...DEFAULT_ROUTING_PROFILE, ownerQuestionUsd: 5 },
		});
		expect(priced.chosen).toBe("strong");
		expect(priced.choices[0]?.expectedOwnerQuestionCostUsd).toBe(0.75);
	});

	it("keeps high priority and high risk Work on frontier choices", () => {
		for (const work of [
			{ priority: "high", risk: "low" },
			{ priority: "normal", risk: "high" },
			{ priority: "urgent", risk: "low" },
			{ priority: "normal", risk: "critical" },
		]) {
			const score = scoreRoutingChoices({
				choices: [cheap, strong],
				similar: [outcome(cheap, 20, 20, 0.1), outcome(strong, 20, 19, 3)],
				sameKind: null,
				mode: { mode: "economy", economySuccessFloor: 0.5 },
				exploration: { bucket: 0 },
				...work,
			});
			expect(score.chosen).toBe("strong");
			expect(score.explorationShare).toBe(0);
			expect(score.explored).toBeUndefined();
			expect(score.choices.find((c) => c.key === "cheap")?.eligible).toBe(
				false,
			);
		}
		expect(
			scoreRoutingChoices({
				choices: [cheap],
				similar: [outcome(cheap, 20, 20, 0.1)],
				sameKind: null,
				mode: adaptive,
				priority: "high",
			}),
		).toMatchObject({ chosen: null, fallback: "no_frontier_choice" });
	});

	it("scores single outcomes and reports when there is no history", () => {
		const input = { choices: [cheap], sameKind: null, mode: adaptive };
		expect(scoreRoutingChoices({ ...input, similar: [] })).toMatchObject({
			chosen: null,
			fallback: "thin_data",
		});
		const estimates = [1, 4, 5].map((attempts) =>
			scoreRoutingChoices({
				...input,
				similar: [outcome(cheap, attempts, attempts, 0)],
			}),
		);
		for (const score of estimates) {
			expect(score.chosen).toBe("cheap");
			expect(score.choices[0]).toMatchObject({
				evidenceLevel: "route",
				measured: true,
			});
		}
		expect(
			estimates[2]!.choices[0]!.expectedSuccess -
				estimates[1]!.choices[0]!.expectedSuccess,
		).toBeLessThan(0.05);
	});

	it("steps up to unmeasured stronger settings without reoffering a failed frontier setting", () => {
		const weaker = { ...strong, key: "weaker", effort: "medium" };
		const input = {
			choices: [cheap, weaker, strong],
			similar: [outcome(weaker, 2, 1, 0.1)],
			sameKind: null,
			mode: adaptive,
			risk: "critical",
			stepUp: true,
		};
		expect(
			scoreRoutingChoices({
				...input,
				lastFailure: weaker,
			}),
		).toMatchObject({
			chosen: strong.key,
			escalatedFrom: expect.stringContaining("(medium)"),
		});
		expect(
			scoreRoutingChoices({
				...input,
				lastFailure: strong,
			}),
		).toMatchObject({
			chosen: weaker.key,
			rung: "reviewer",
		});
	});

	it("steps up from a below-bar frontier setting, then climbs to review, split and the owner", () => {
		const higher = { ...strong, key: "higher", effort: "xhigh" };
		const highest = { ...strong, key: "highest", effort: "max" };
		const input = {
			choices: [strong, higher],
			similar: [outcome(strong, 20, 8, 1)],
			sameKind: null,
			mode: adaptive,
			priority: "high",
		};
		// The untried xhigh only borrows high's rate; it is still the step up.
		const first = scoreRoutingChoices(input);
		expect(first).toMatchObject({
			chosen: higher.key,
			fallback: null,
			rung: "stronger_settings",
		});
		expect(first.summary).toMatch(/Step-up rung.*below the 85% bar/);
		expect(
			scoreRoutingChoices({ ...input, choices: [strong, higher, highest] }),
		).toMatchObject({ chosen: highest.key });
		// A failed xhigh off the menu still outranks high: no downgrade is
		// labelled a step up; the next rung is a reviewed run.
		const failed = { ...input, choices: [strong], lastFailure: higher };
		const reviewed = scoreRoutingChoices({
			...failed,
			failedSettings: [higher],
		});
		expect(reviewed).toMatchObject({ chosen: strong.key, rung: "reviewer" });
		expect(reviewed.summary).toMatch(/^Reviewer rung: .*\(xhigh\) failed/);
		expect(
			scoreRoutingChoices({ ...failed, usedRungs: ["reviewer"] }),
		).toMatchObject({ chosen: strong.key, rung: "split" });
		expect(
			scoreRoutingChoices({ ...failed, usedRungs: ["reviewer", "split"] }),
		).toMatchObject({
			chosen: null,
			fallback: "below_success_floor",
			rung: "owner",
		});
		// Neither later rung reruns a failed setting: after the reviewed run
		// failed on high, the split uses another setting or falls to the owner.
		const weaker = { ...strong, key: "weaker", effort: "medium" };
		const reviewFailed = {
			...input,
			lastFailure: strong,
			failedSettings: [strong, higher],
			usedRungs: ["reviewer"],
		};
		expect(
			scoreRoutingChoices({ ...reviewFailed, choices: [weaker, strong] }),
		).toMatchObject({ chosen: weaker.key, rung: "split" });
		const owner = scoreRoutingChoices({ ...reviewFailed, choices: [strong] });
		expect(owner).toMatchObject({ chosen: null, rung: "owner" });
		expect(owner.summary).toMatch(/no split can run without repeating one/);
		// A menu of only failed settings skips the reviewer rung too.
		expect(
			scoreRoutingChoices({ ...reviewFailed, choices: [strong], usedRungs: [] })
				.summary,
		).toMatch(/no reviewed run or split can run/);
	});

	it("picks the strongest offered frontier setting for critical Work with thin data", () => {
		const higher = { ...strong, key: "higher", effort: "xhigh" };
		const pick = scoreRoutingChoices({
			choices: [cheap, strong, higher],
			similar: [outcome(cheap, 20, 20, 0.1)],
			sameKind: null,
			mode: adaptive,
			risk: "critical",
		});
		expect(pick).toMatchObject({ chosen: higher.key, fallback: null });
		expect(pick.summary).toMatch(/Step-up rung.*Selected on judgment/);
	});

	it("uses wider kind history without counting the similar cohort twice", () => {
		const score = scoreRoutingChoices({
			choices: [cheap, strong],
			similar: [outcome(cheap, 2, 0, 0.1)],
			sameKind: [outcome(cheap, 10, 9, 0.1)],
			mode: adaptive,
		});
		expect(score.choices[0]).toMatchObject({ source: "kind", attempts: 10 });
		expect(score.choices[0]!.expectedSuccess).toBeGreaterThan(0.75);
	});

	it("shares model and effort across wrappers and backs off to family then all routes", () => {
		const direct = {
			...cheap,
			tool: "codex",
			model: "fictional-6.2-fast",
			effort: "high",
		};
		const wrapped = {
			...direct,
			key: "wrapped",
			tool: "thread-host",
			model: "fictional-provider/fictional-6.2-fast",
		};
		const family = { ...direct, key: "family", model: "fictional-6.1-fast" };
		const otherEffort = { ...direct, key: "other-effort", effort: "low" };
		const score = scoreRoutingChoices({
			choices: [direct, wrapped, family, otherEffort, strong],
			similar: [outcome(wrapped, 3, 3, 0.2), outcome(direct, 1, 0, 1)],
			sameKind: null,
			mode: adaptive,
		});
		expect(score.choices).toMatchObject([
			{ evidenceLevel: "route", attempts: 4, expectedCostUsd: 1 },
			{
				evidenceLevel: "route",
				attempts: 4,
				expectedCostUsd: expect.closeTo(0.2),
			},
			{ evidenceLevel: "family", attempts: 4 },
			{ evidenceLevel: "family", attempts: 4 },
			{ evidenceLevel: "all", attempts: 4 },
		]);
		expect(
			score.choices[1]!.expectedSuccess - score.choices[0]!.expectedSuccess,
		).toBeLessThan(0.1);
	});

	it("scores each harness, provider and model, pooling the model across providers", () => {
		const azure = {
			...cheap,
			key: "azure",
			tool: "thread-host",
			model: "opencode/azure/fictional-6.2",
			provider: "opencode/azure",
			effort: null,
		};
		const openrouter = {
			...azure,
			key: "openrouter",
			model: "opencode/openrouter/fictional-6.2",
			provider: "opencode/openrouter",
		};
		const codex = {
			...azure,
			key: "codex",
			tool: "codex",
			model: "fictional-6.2",
		};
		delete (codex as Partial<typeof codex>).provider;
		// Thread-host Attempts usually record the model the provider reports.
		const history = (model: string, attempts: number, verified: number) =>
			outcome({ ...azure, model }, attempts, verified, 0.2);
		const score = scoreRoutingChoices({
			choices: [azure, openrouter, codex, strong],
			similar: [
				history("azure/fictional-6.2", 6, 6),
				history("codex/fictional-6.2", 4, 0),
				outcome(strong, 2, 1, 1),
			],
			sameKind: null,
			mode: adaptive,
		});
		expect(score.choices).toMatchObject([
			{
				evidenceLevel: "route",
				attempts: 10,
				route: {
					harness: "thread-host/opencode",
					provider: "azure",
					model: "fictional-6.2",
				},
			},
			{
				evidenceLevel: "model",
				attempts: 10,
				route: { harness: "thread-host/opencode", provider: "openrouter" },
			},
			{
				evidenceLevel: "model",
				route: { harness: "codex", provider: "openai", model: "fictional-6.2" },
			},
			{ evidenceLevel: "route", attempts: 2 },
		]);
		const [azureScore, openrouterScore, codexScore] = score.choices;
		// A new provider starts from the model's pooled record, and the
		// provider with verified successes scores above it.
		expect(openrouterScore!.expectedSuccess).toBe(codexScore!.expectedSuccess);
		expect(azureScore!.expectedSuccess).toBeGreaterThan(
			openrouterScore!.expectedSuccess,
		);
	});

	it("keeps two provider instances serving one model apart by their recorded provider key", () => {
		const personal = {
			...cheap,
			key: "personal",
			tool: "thread-host",
			model: "opencode/azure/fictional-6.2",
			provider: "opencode/azure",
			effort: null,
		};
		const team = {
			...personal,
			key: "team",
			model: "opencode-team/azure/fictional-6.2",
			provider: "opencode-team/azure",
		};
		const scoreFor = (choices: ScoringChoice[]) =>
			scoreRoutingChoices({
				choices,
				// Attempts record the model the provider reports, plus the
				// runner's provider key.
				similar: [
					{
						...outcome(
							{ ...personal, model: "azure/fictional-6.2" },
							6,
							6,
							0.2,
						),
						provider: personal.provider,
					},
					{
						...outcome({ ...team, model: "azure/fictional-6.2" }, 6, 0, 1),
						provider: team.provider,
					},
				],
				sameKind: null,
				mode: adaptive,
			});
		const score = scoreFor([personal, team]);
		const [personalScore, teamScore] = score.choices;
		expect(personalScore).toMatchObject({
			evidenceLevel: "route",
			attempts: 12,
			expectedCostUsd: expect.closeTo(0.2),
		});
		expect(teamScore).toMatchObject({
			evidenceLevel: "route",
			attempts: 12,
			expectedCostUsd: 1,
		});
		expect(personalScore!.expectedSuccess).toBeGreaterThan(
			teamScore!.expectedSuccess,
		);
		expect(
			scoreFor([
				{ ...personal, provider: null },
				{ ...team, provider: "opencode-team" },
			]).choices,
		).toEqual(score.choices);
		// A direct harness records the model without its provider prefix.
		const direct = {
			...cheap,
			key: "direct-azure",
			tool: "opencode",
			model: "azure/fictional-6.2",
			provider: "azure",
			effort: null,
		};
		const directOther = {
			...direct,
			key: "direct-openrouter",
			model: "openrouter/fictional-6.2",
			provider: "openrouter",
		};
		expect(
			scoreRoutingChoices({
				choices: [direct, directOther],
				similar: [
					{
						...outcome({ ...direct, model: "fictional-6.2" }, 4, 4, 0.2),
						provider: "azure",
					},
				],
				sameKind: null,
				mode: adaptive,
			}).choices.map((choice) => choice.evidenceLevel),
		).toEqual(["route", "model"]);
	});

	it("resolves recorded models the same way on any menu", () => {
		const hosted = {
			...cheap,
			key: "hosted",
			tool: "thread-host",
			model: "opencode/azure/fictional-6.2",
			provider: "opencode/azure",
			effort: null,
		};
		const codex = {
			...hosted,
			key: "codex",
			tool: "codex",
			model: "fictional-6.2",
			provider: null,
		};
		// Custom instances whose names look like a recorded provider namespace
		// or prefix: "azure/fictional-6.2" and "team/fictional-6.2".
		const azureInstance = {
			...hosted,
			key: "azure-instance",
			model: "azure/fictional-6.2",
			provider: null,
		};
		const team = { ...azureInstance, key: "team", model: "team/fictional-6.2" };
		const similar = [
			outcome({ ...hosted, model: "azure/fictional-6.2" }, 6, 6, 0.2),
			outcome({ ...hosted, model: "team/fictional-6.2" }, 3, 3, 0.2),
			outcome(codex, 4, 0, 0.2),
			outcome(strong, 20, 2, 1),
		];
		const score = (choices: ScoringChoice[]) =>
			scoreRoutingChoices({ choices, similar, sameKind: null, mode: adaptive })
				.choices;
		const standard = score([hosted, codex]);
		expect(standard).toMatchObject([
			{ evidenceLevel: "route", attempts: 13 },
			{ evidenceLevel: "route", attempts: 13 },
		]);
		expect(score([hosted, codex, azureInstance, team]).slice(0, 2)).toEqual(
			standard,
		);
		expect(score([codex])).toEqual(standard.slice(1));
		// A custom instance with a provider keeps its recorded route and cost.
		const teamAzure = {
			...hosted,
			key: "team-azure",
			model: "opencode-team/azure/fictional-6.2",
			provider: "opencode-team/azure",
		};
		similar.push(outcome(teamAzure, 12, 12, 0.5));
		expect(score([teamAzure, { ...teamAzure, provider: null }])).toMatchObject(
			[0, 1].map(() => ({
				evidenceLevel: "route",
				attempts: 25,
				expectedCostUsd: expect.closeTo((6 * 0.2 + 12 * 0.5) / 18),
			})),
		);
	});

	it("samples a route with only pooled evidence within both the mode and policy shares", () => {
		const input = {
			choices: [cheap, { ...strong, unitCost: 1 }],
			similar: [outcome(cheap, 20, 1, 0.1)],
			sameKind: null,
			mode: adaptive,
			risk: "low",
		};
		// The pooled route wins the fixed draw. Regular scoring accounts for cost.
		const decide = (bucket: number, share: number) =>
			scoreRoutingChoices({
				...input,
				exploration: { bucket, share, random: () => 0.25 },
			});
		expect(decide(0.04, 0.05)).toMatchObject({
			chosen: "strong",
			explored: true,
			explorationShare: 0.05,
			summary: expect.stringContaining("all routes, 20 pooled attempts"),
		});
		expect(decide(0.05, 0.05)).toMatchObject({ chosen: "cheap" });
		expect(decide(0.11, 1)).toMatchObject({
			chosen: "cheap",
			explorationShare: 0.1,
		});
		expect(decide(0, 0).explored).toBeUndefined();
	});

	it("picks the best score and reports when measured choices miss the floor", () => {
		const score = scoreRoutingChoices({
			choices: [cheap, strong],
			similar: [outcome(cheap, 20, 12, 0.1), outcome(strong, 20, 13, 1)],
			sameKind: null,
			mode: adaptive,
		});
		expect(score).toMatchObject({
			chosen: "cheap",
			fallback: null,
		});
		expect(score.summary).toContain(
			"below the 70% success floor (no measured choice clears it)",
		);
	});

	it("moves routine Work up one step after a failed Attempt", () => {
		const higherEffort = { ...cheap, key: "cheap-high", effort: "high" };
		const score = scoreRoutingChoices({
			choices: [cheap, higherEffort, strong],
			similar: [outcome(cheap, 20, 19, 0.1), outcome(strong, 20, 19, 3)],
			sameKind: null,
			mode: adaptive,
			lastFailure: { tool: "devin", model: "swe", effort: "model-default" },
		});
		expect(score.chosen).toBe("cheap-high");
		expect(score.escalatedFrom).toBe("devin swe (model-default)");
	});

	it("prices weekly pacing pressure even for prepaid choices with zero measured cost", () => {
		const cheaper = { ...cheap, pacePressure: 1 };
		const other = { ...strong, difficulty: cheap.difficulty };
		const scoring = scoreRoutingChoices({
			choices: [cheaper, other],
			similar: [outcome(cheaper, 20, 20, 0), outcome(other, 20, 20, 0)],
			sameKind: null,
			mode: adaptive,
		});
		expect(scoring.chosen).toBe(other.key);
		expect(scoring.choices.map((choice) => choice.expectedCostUsd)).toEqual([
			0, 0,
		]);
	});

	it("matches unprefixed thread-host outcomes and weighs unitCost when outcomes lack settled spend", () => {
		const codexThread: ScoringChoice = {
			key: "thread-host.codex.0",
			tool: "thread-host",
			model: "codex/example-sol",
			effort: "medium",
			frontier: true,
			unitCost: 0.15,
		};
		const claudeThread: ScoringChoice = {
			key: "thread-host.claudeAgent.1",
			tool: "thread-host",
			model: "claudeAgent/example-sonnet",
			effort: "medium",
			frontier: true,
			unitCost: 0.45,
		};
		const score = scoreRoutingChoices({
			choices: [claudeThread, codexThread],
			similar: [
				{
					tool: "thread-host",
					model: "example-sol",
					effort: "medium",
					attempts: 20,
					weightedAttempts: 20,
					weightedVerified: 18,
					costMicros: 0,
					pricedAttempts: 0,
				},
				{
					tool: "thread-host",
					model: "example-sonnet",
					effort: "medium",
					attempts: 20,
					weightedAttempts: 20,
					weightedVerified: 18,
					costMicros: 0,
					pricedAttempts: 0,
				},
			],
			sameKind: null,
			mode: adaptive,
		});
		expect(score.chosen).toBe("thread-host.codex.0");
		expect(
			score.choices.find((c) => c.key === "thread-host.codex.0"),
		).toMatchObject({
			attempts: 20,
			expectedCostUsd: 0.15,
		});
		expect(
			score.choices.find((c) => c.key === "thread-host.claudeAgent.1"),
		).toMatchObject({
			attempts: 20,
			expectedCostUsd: 0.45,
		});
	});
});
