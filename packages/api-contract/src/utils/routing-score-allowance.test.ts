import { describe, expect, it } from "vite-plus/test";
import { creditPoolReading } from "./credit-pool-pacing";
import { routeLabel, type ChoiceAllowance } from "./routing-allowance";
import { routeShareKey } from "./routing-route";
import { pickRoute } from "./routing-score";
import type { ScoringChoice, ScoringOutcome } from "./routing-score-types";

const unreported: ChoiceAllowance = {
	subscription: false,
	state: null,
	summary: null,
	windows: [],
};
const credits: ChoiceAllowance = {
	...unreported,
	state: "credits_available",
	credits: { balanceUsd: 500, dailySpendUsd: 0 },
};
const bedrock = {
	key: "bedrock-opus",
	tool: "t3",
	model: "opencode/amazon-bedrock/us.anthropic.claude-opus-5-5",
	effort: null,
	unitCost: 1.06,
	allowance: credits,
} satisfies ScoringChoice;
const azure = {
	...bedrock,
	key: "azure-astra",
	model: "opencode/azure/gpt-6.2-astra",
	unitCost: 4.05,
} satisfies ScoringChoice;

const weekly: ChoiceAllowance["windows"][number] = {
	window: "Weekly",
	state: "within_pace",
	todaySharePercent: 10,
	forecastTodayPercent: 6,
	modelSpecific: false,
};
const opus = {
	key: "plan-opus",
	tool: "t3",
	model: "claudeAgent/claude-opus-5-5",
	effort: "high",
	unitCost: 0.04,
	allowance: {
		subscription: true,
		plan: "claudeAgent",
		state: "within_pace",
		summary: null,
		windows: [weekly],
	},
} satisfies ScoringChoice;
const ahead = {
	...opus,
	allowance: { ...opus.allowance, state: "ahead_of_pace", windows: [] },
} satisfies ScoringChoice;
const fable = {
	...opus,
	key: "plan-fable",
	model: "claudeAgent/claude-fable-5-2",
} satisfies ScoringChoice;
const expiring = {
	...fable,
	allowance: {
		...fable.allowance,
		state: "expiring",
		windows: [{ ...weekly, state: "expiring" }],
	},
} satisfies ScoringChoice;

const now = Date.parse("2026-12-16T12:00:00Z");
function withPool(route: ScoringChoice, sinceBalanceUsd = 0): ScoringChoice {
	return {
		...route,
		allowance: unreported,
		creditPool: creditPoolReading(
			route.key,
			route.key,
			{
				originalUsd: 100,
				expiresAt: "2026-12-31T00:00:00Z",
				balance: { asOf: "2026-12-16T06:00:00Z", remainingUsd: 100 },
			},
			now,
			{ sinceBalanceUsd, inWindowUsd: 0 },
		),
	};
}

function outcome(
	{ tool, model, effort }: ScoringChoice,
	successes: number,
	minutes?: number,
): ScoringOutcome {
	return {
		tool,
		model,
		effort,
		attempts: 40,
		successes,
		weightedAttempts: 40,
		weightedSuccesses: successes,
		costMicros: 0,
		pricedAttempts: 0,
		...(minutes === undefined
			? {}
			: { wallTimeMs: 40 * minutes * 60_000, timedAttempts: 40 }),
	};
}

function choose(
	choices: ScoringChoice[],
	options: Partial<Omit<Parameters<typeof pickRoute>[0], "choices">> = {},
) {
	return pickRoute({
		choices,
		allowancePacing: true,
		outcomes: [],
		providers: {},
		seed: "work",
		now,
		...options,
	});
}

describe("allowance pacing", () => {
	it.each(["ahead_of_pace", "missing", "stale", "exhausted"] as const)(
		"holds direct and hosted ChatGPT subscriptions even as a last resort: %s",
		(state) => {
			for (const tool of ["codex", "t3"]) {
				const plan = {
					...opus,
					tool,
					model: tool === "t3" ? "codex/gpt-6" : "gpt-6",
					allowance: { ...opus.allowance, plan: "codex", state },
				};
				expect(choose([plan]).chosen).toBeNull();
				expect(
					choose([
						{
							...plan,
							allowance: {
								...plan.allowance,
								state: "within_pace",
								windows: [],
							},
						},
					]).chosen,
				).toBeNull();
				expect(
					choose([plan, bedrock], {
						outcomes: [outcome(plan, 38), outcome(bedrock, 28)],
					}).chosen,
				).toBe(bedrock.key);
				expect(
					choose([
						{ ...plan, allowance: { ...plan.allowance, state: "within_pace" } },
					]).chosen,
				).toBe(plan.key);
			}
		},
	);
	it("charges for lost starts without marking them as model failures", () => {
		const peer = { ...azure, unitCost: bedrock.unitCost };
		const result = choose([bedrock, peer], {
			outcomes: [
				{
					...outcome(bedrock, 30),
					excludedFailures: { dispatch: 0, infrastructure: 30, unknown: 0 },
				},
				outcome(peer, 30),
			],
		});
		expect(result.choices[0]?.expectedSuccess).toBe(
			result.choices[1]?.expectedSuccess,
		);
		expect(result.chosen).toBe(peer.key);
	});
	it("shifts comparable work away from a congested runner", () => {
		const peer = { ...azure, unitCost: bedrock.unitCost, runnerLoad: 0 };
		expect(
			choose([{ ...bedrock, runnerLoad: 20 }, peer], {
				outcomes: [outcome(bedrock, 30, 8), outcome(peer, 30, 10)],
			}).chosen,
		).toBe(peer.key);
	});
	it("honors the runner menu order between funded pools and spare subscriptions", () => {
		const funded = withPool(bedrock);
		const plan = { ...opus, model: "codex/gpt-6.2-sol" };
		const score = choose([funded, plan]);
		expect(score.chosen).toBe(bedrock.key);
		expect(score.summary).toContain(
			"runner policy lists this funded credit pool",
		);
		expect(score.subscriptionHeadroomSkipped).toBeUndefined();
		expect(choose([plan, funded]).chosen).toBe(plan.key);
		expect(choose([withPool(bedrock, 99.5), plan]).chosen).toBe(plan.key);
		expect(
			choose([funded, plan], {
				outcomes: [outcome(bedrock, 20), outcome(plan, 36)],
			}).chosen,
		).toBe(plan.key);
	});

	it("uses spare subscription allowance within its own success margin", () => {
		const plan = { ...opus, model: "codex/gpt-6.2-sol" };
		const pick = (offered: ScoringChoice, margin?: number) =>
			choose([offered, withPool(azure)], {
				outcomes: [outcome(plan, 28), outcome(azure, 34)],
				profile: {
					defaultRoute: null,
					routes: [],
					decisions: { subscriptionSuccessMarginPercent: margin },
				},
			}).chosen;
		expect(pick(plan)).toBe(azure.key);
		expect(pick(plan, 20)).toBe(plan.key);
		// Allowance ahead of its pace gets no wider margin.
		expect(
			pick({ ...plan, allowance: { ...ahead.allowance, plan: "other" } }, 20),
		).toBe(azure.key);
	});

	it("cannot revive an organization-disabled route through a local default", () => {
		const route = { tool: "t3", model: null, effort: null };
		expect(
			choose([azure], {
				profile: { defaultRoute: route, routes: [{ ...route, enabled: true }] },
				organizationProfile: {
					defaultRoute: null,
					routes: [{ ...route, enabled: false }],
				},
			}).chosen,
		).toBeNull();
	});

	it("prefers credits projected to last but can still use a short runway", () => {
		const shortRunway = withPool(bedrock, 25);
		expect(choose([shortRunway, withPool(azure)]).chosen).toBe(azure.key);
		expect(choose([shortRunway]).chosen).toBe(bedrock.key);
	});

	it("breaks a tie by runner load unless a default route is configured", () => {
		const routes = [
			{ ...bedrock, runnerLoad: 4 },
			{ ...azure, unitCost: bedrock.unitCost, runnerLoad: 1 },
		];
		expect(choose(routes).chosen).toBe(azure.key);
		expect(
			choose(routes, {
				profile: { defaultRoute: bedrock, routes: [] },
			}).chosen,
		).toBe(bedrock.key);
	});

	it("applies the configured traffic share outside allowance pacing only", () => {
		const options = {
			profile: { defaultRoute: opus, routes: [], maxRouteShare: 0.5 },
			recentPicks: new Map([
				[routeShareKey(opus), 60],
				[routeShareKey(azure), 40],
			]),
		};
		expect(choose([azure, opus], options).chosen).toBe(opus.key);
		expect(
			choose([azure, opus], { ...options, allowancePacing: false }).chosen,
		).toBe(azure.key);
	});

	it("uses the cheaper verified credits when the plan runs ahead of pace", () => {
		expect(choose([azure, ahead, bedrock]).chosen).toBe(bedrock.key);
	});

	it("uses a fresh provider pool for overflow even without startup credits", () => {
		expect(choose([ahead, withPool(bedrock)]).chosen).toBe(bedrock.key);
	});

	it.each([
		["unreported", unreported],
		[
			"below run cost after daily spend",
			{ ...credits, credits: { balanceUsd: 5, dailySpendUsd: 4.5 } },
		],
	] as const)(
		"keeps ahead-of-pace allowance when credits are %s",
		(_, allowance) => {
			expect(choose([{ ...bedrock, allowance }, ahead]).chosen).toBe(opus.key);
		},
	);

	it.each(["stale", "missing"] as const)(
		"does not count %s allowance as spare",
		(state) => {
			const unavailable = {
				...opus,
				allowance: { ...opus.allowance, state, windows: [] },
			};
			expect(choose([unavailable, bedrock]).chosen).toBe(bedrock.key);
		},
	);

	describe("Claude allowance forecast to go unused", () => {
		const unused = {
			...weekly,
			reservePercent: 15,
			projectedLeftAtResetPercent: 90,
		};
		const plan = (window = unused): ScoringChoice => ({
			...opus,
			allowance: { ...opus.allowance, windows: [window] },
		});
		const claude = plan();
		const funded = withPool(bedrock);
		// Claude has no results of its own; the family prior puts it 5-15 points lower.
		const outcomes = [outcome(bedrock, 40), outcome(azure, 32)];
		const untried = {
			...claude,
			model: "claudeAgent/claude-sonnet-5-6",
		} satisfies ScoringChoice;
		const spend = { exploreSurplus: true, outcomes };

		it("tries a barely measured route ahead of funded credits", () => {
			const score = choose([funded, untried], spend);
			const [best, tried] = score.choices.map((c) => c.expectedSuccess!);
			expect(best! - tried!).toBeGreaterThan(0.05);
			expect(best! - tried!).toBeLessThan(0.15);
			expect(score.chosen).toBe(untried.key);
			expect(score.summary).toContain(
				"forecast to reset with allowance unused",
			);
			expect(choose([funded, untried], { outcomes }).chosen).toBe(funded.key);
		});

		it("goes before a comparable credit pool only while the surplus lasts", () => {
			const pick = (choice: ScoringChoice) => choose([funded, choice]).chosen;
			expect(pick(claude)).toBe(claude.key);
			expect(pick(plan({ ...unused, projectedLeftAtResetPercent: 20 }))).toBe(
				funded.key,
			);
			expect(pick({ ...claude, allowance: opus.allowance })).toBe(funded.key);
		});

		it("judges a route on its own results once it has enough", () => {
			expect(
				choose([funded, claude], {
					outcomes: [outcome(bedrock, 40), outcome(claude, 34)],
				}).chosen,
			).toBe(funded.key);
		});

		it("explores on part of hard Work and stops at the route share limit", () => {
			const picks = Array.from(
				{ length: 200 },
				(_, index) =>
					choose([funded, untried], {
						...spend,
						hardWork: true,
						seed: `work-${index}`,
					}).chosen,
			).filter((key) => key === untried.key).length;
			expect(picks).toBeGreaterThan(70);
			expect(picks).toBeLessThan(130);
			expect(
				choose([funded, untried], {
					...spend,
					recentPicks: new Map([
						[routeShareKey(untried), 60],
						[routeShareKey(azure), 40],
					]),
				}).chosen,
			).toBe(funded.key);
		});

		it("opens a route reserved for hard Work only while the surplus lasts", () => {
			const pick = (
				choice: ScoringChoice,
				options?: Parameters<typeof choose>[1],
			) =>
				choose([funded, { ...choice, reservedForHard: true }], options).chosen;
			const spent = plan({ ...unused, projectedLeftAtResetPercent: 20 });
			expect(pick(claude)).toBe(claude.key);
			expect(pick(spent)).toBe(funded.key);
			expect(choose([{ ...spent, reservedForHard: true }]).chosen).toBeNull();
			expect(
				pick(claude, {
					recentPicks: new Map([
						[routeShareKey(claude), 60],
						[routeShareKey(azure), 40],
					]),
				}),
			).toBe(funded.key);
		});

		it("leaves ChatGPT behind funded credits", () => {
			const chatGpt = {
				...claude,
				model: "codex/gpt-6.2-sol",
				allowance: { ...claude.allowance!, plan: "codex" },
			};
			expect(choose([funded, chatGpt]).chosen).toBe(funded.key);
		});
	});

	it("shares picks between open plans by their allowance per hour until reset", () => {
		const plan = (
			route: ScoringChoice,
			name: string,
			window: Partial<ChoiceAllowance["windows"][number]>,
			planPicks = 0,
		): ScoringChoice => ({
			...route,
			allowance: {
				...opus.allowance,
				plan: name,
				planPicks,
				windows: [{ ...weekly, reservePercent: 15, ...window }],
			},
		});
		const chatGpt = { ...opus, key: "chatgpt", model: "codex/gpt-6.2-sol" };
		const inHours = (hours: number) =>
			new Date(now + hours * 3_600_000).toISOString();
		// 25 Dec 2026: ChatGPT had just reset; Claude had 53 hours and a burst.
		const soon = {
			usedPercent: 33,
			resetsAt: inHours(53),
			todaySharePercent: 23.7,
			forecastTodayPercent: 20.9,
			projectedLeftAtResetPercent: 21,
		};
		const later = {
			usedPercent: 1,
			resetsAt: inHours(168),
			todaySharePercent: 12,
			forecastTodayPercent: null,
			projectedLeftAtResetPercent: 90,
		};
		expect(
			choose([plan(opus, "claudeAgent", later), plan(chatGpt, "codex", soon)])
				.chosen,
		).toBe(chatGpt.key);
		expect(
			choose([plan(chatGpt, "codex", later), plan(opus, "claudeAgent", soon)])
				.chosen,
		).toBe(opus.key);

		let claudePicks = 0;
		let chatGptPicks = 0;
		for (let index = 0; index < 12; index++) {
			const claude = plan(
				opus,
				"claudeAgent",
				{ usedPercent: 10, resetsAt: inHours(48) },
				claudePicks,
			);
			const chat = plan(
				chatGpt,
				"codex",
				{ usedPercent: 10, resetsAt: inHours(96) },
				chatGptPicks,
			);
			if (choose([claude, chat]).chosen === opus.key) claudePicks++;
			else chatGptPicks++;
		}
		expect([claudePicks, chatGptPicks]).toEqual([8, 4]);
	});

	it("prefers allowance that would expire at reset", () => {
		expect(choose([opus, expiring]).chosen).toBe(fable.key);
	});

	it("spends Fable's own window on hard Work and saves it on routine Work", () => {
		const dedicated = {
			...fable,
			allowance: {
				...fable.allowance,
				windows: [
					weekly,
					{ ...weekly, window: "Weekly · Fable", modelSpecific: true },
				],
			},
		};
		expect(choose([opus, dedicated], { hardWork: true }).chosen).toBe(
			fable.key,
		);
		expect(choose([dedicated, opus]).chosen).toBe(opus.key);
	});

	it("takes the faster credit route only when its price is close to the cheapest", () => {
		const fast = { ...azure, unitCost: 1.15 };
		const outcomes = [outcome(bedrock, 30, 30), outcome(fast, 30, 10)];
		expect(choose([bedrock, fast], { outcomes }).chosen).toBe(fast.key);
		expect(
			choose([bedrock, { ...fast, unitCost: 2.5 }], { outcomes }).chosen,
		).toBe(bedrock.key);
	});

	it("keeps the cheaper uncalibrated leader in contention against a legacy +0.9 boost", () => {
		const score = choose([azure, withPool(bedrock)], {
			outcomes: [outcome(bedrock, 32), outcome(azure, 31)],
			calibration: new Map([[routeLabel(azure), 0.9]]),
		});
		expect(score.chosen).toBe(bedrock.key);
		expect(
			score.choices.find(({ key }) => key === azure.key)?.calibrationOffset,
		).toBe(0.05);
	});

	it("reports headroom below the success margin separately from avoidable credit use", () => {
		const score = choose([opus, bedrock], {
			outcomes: [outcome(bedrock, 36), outcome(opus, 20)],
		});
		expect(score.chosen).toBe(bedrock.key);
		expect(score.subscriptionHeadroomBelowMargin).toEqual([
			"claudeAgent Weekly",
		]);
		expect(score.subscriptionHeadroomSkipped).toBeUndefined();
	});

	it("paces allowance within the active escalation step", () => {
		// Without allowance pacing Bedrock is cheaper; outside the step Fable would win.
		const plan = { ...opus, unitCost: 2 };
		expect(
			choose([bedrock, plan, expiring], {
				profile: {
					defaultRoute: null,
					routes: [],
					escalationLadder: { steps: [[bedrock, plan], [expiring]] },
				},
				escalation: { hard: false },
			}).chosen,
		).toBe(opus.key);
	});
});
