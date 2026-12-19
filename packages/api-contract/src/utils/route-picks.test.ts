import { describe, expect, it } from "vite-plus/test";
import { creditPoolReading } from "./credit-pool-pacing";
import { platformRunnerPolicy } from "../schemas/runner-policy";
import {
	routeCreditPoolId,
	effectiveProviders,
} from "./runner-provider-resolution";
import { routeShareKey } from "./routing-route";
import { pickRoute } from "./routing-score";
import type {
	RoutingScore,
	ScoringChoice,
	ScoringOutcome,
} from "./routing-score-types";
import { countModelPicks, reportRoutePicks } from "./route-picks";

const menu: ScoringChoice[] = [
	{ key: "bedrock", tool: "claude-code", model: "bedrock-opus", effort: null },
	{ key: "plan", tool: "claude-code", model: null, effort: null },
];

const evenOutcomes = ["bedrock-opus", null].map((model) => ({
	tool: "claude-code",
	model,
	effort: null,
	attempts: 20,
	successes: 18,
	weightedAttempts: 20,
	weightedSuccesses: 18,
	costMicros: 0,
	pricedAttempts: 0,
}));

function pick(recentPicks?: Map<string, number>, maxRouteShare?: number) {
	return pickRoute({
		choices: menu,
		outcomes: evenOutcomes,
		seed: "work",
		providers: {},
		now: 0,
		profile: {
			defaultRoute: null,
			routes: [],
			...(maxRouteShare !== undefined && { maxRouteShare }),
		},
		recentPicks,
	});
}

describe("a model's share of recent picks", () => {
	const shareOf = (key: string | null) =>
		routeShareKey(menu.find((choice) => choice.key === key)!);
	const other = (score: RoutingScore) =>
		menu.find(({ key }) => key !== score.chosen)!.key;

	it("holds back a route past the limit while another can run", () => {
		const free = pick();
		const heavy = new Map([
			[shareOf(free.chosen), 60],
			[shareOf(other(free)), 40],
		]);
		const capped = pick(heavy);
		expect(capped.chosen).toBe(other(free));
		expect(capped.summary).toContain(
			"held: its model has 60% of the last 100 picks",
		);
	});

	it("lets a route take everything when the profile limit is off", () => {
		const free = pick();
		const heavy = new Map([[shareOf(free.chosen), 90]]);
		expect(pick(heavy, 1).chosen).toBe(free.chosen);
	});

	it("ignores share until there are enough recent picks", () => {
		const free = pick();
		expect(pick(new Map([[shareOf(free.chosen), 5]])).chosen).toBe(free.chosen);
	});

	it("still picks a route when every route is over the limit", () => {
		const both = new Map(menu.map((choice) => [routeShareKey(choice), 50]));
		expect(pick(both, 0.1).chosen).not.toBeNull();
	});

	it("counts one model's picks on every provider toward its limit", () => {
		const ordered: ScoringChoice[] = [
			{
				key: "bedrock-sonnet",
				tool: "t3",
				model: "opencode/amazon-bedrock/us.anthropic.claude-sonnet-5-5",
				effort: null,
			},
			{
				key: "agent-sonnet",
				tool: "t3",
				model: "claudeAgent/claude-sonnet-5-5",
				effort: null,
			},
			{
				key: "azure",
				tool: "t3",
				model: "opencode/azure/gpt-6.2-sol",
				effort: null,
			},
		];
		const score = (recentPicks: Map<string, number>) =>
			pickRoute({
				choices: ordered,
				preferConfiguredOrder: true,
				outcomes: [],
				providers: {},
				seed: "work",
				recentPicks,
			});
		const picks = (rows: [string, number][]) =>
			countModelPicks(
				rows.map(([key, count]) => {
					const choice = ordered.find((route) => route.key === key)!;
					return { tool: choice.tool, model: choice.model, picks: count };
				}),
			);
		expect(
			score(
				picks([
					["bedrock-sonnet", 2],
					["agent-sonnet", 2],
					["azure", 8],
				]),
			).chosen,
		).toBe("bedrock-sonnet");
		// Each Sonnet route alone is under half; together they are past it.
		expect(
			score(
				picks([
					["bedrock-sonnet", 4],
					["agent-sonnet", 3],
					["azure", 5],
				]),
			).chosen,
		).toBe("azure");
	});
});

it("uses broader per-run prices for comparable routes and keeps a substantial success advantage", () => {
	const choices = [
		{ key: "strong", tool: "t3", model: "example/strong", effort: null },
		{ key: "cheaper", tool: "t3", model: "example/cheaper", effort: null },
	];
	const outcomes = choices.map(({ tool, model, effort }) => ({
		tool,
		model,
		effort,
		attempts: 10_000,
		successes: 9_000,
		weightedAttempts: 10_000,
		weightedSuccesses: 9_000,
		costMicros: 0,
		pricedAttempts: 0,
	}));
	const score = (successes: number) =>
		pickRoute({
			choices,
			outcomes: [
				outcomes[0]!,
				{ ...outcomes[1]!, successes, weightedSuccesses: successes },
			],
			costOutcomes: [
				{ ...outcomes[0]!, costMicros: 20_000_000, pricedAttempts: 10 },
				{ ...outcomes[1]!, costMicros: 1_300_000, pricedAttempts: 10 },
			],
			providers: {},
			seed: "work",
		});
	expect(score(8_600)).toMatchObject({
		chosen: "cheaper",
		choices: [{ expectedCostUsd: 2 }, { expectedCostUsd: 0.13 }],
	});
	expect(score(7_500).chosen).toBe("strong");
});

it("compares cost per landed Work, so retries can outweigh a lower price per run", () => {
	const row = (model: string, successes: number, costMicros: number) => ({
		tool: "codex",
		model,
		effort: null,
		attempts: 10_000,
		successes,
		weightedAttempts: 10_000,
		weightedSuccesses: successes,
		costMicros,
		pricedAttempts: costMicros ? 10_000 : 0,
	});
	const score = pickRoute({
		choices: ["example/steady", "example/flaky", "example/unpriced"].map(
			(model) => ({ key: model, tool: "codex", model, effort: null }),
		),
		outcomes: [
			row("example/steady", 9_000, 10_000 * 1_000_000),
			row("example/flaky", 8_600, 10_000 * 970_000),
			row("example/unpriced", 5_000, 0),
		],
		providers: {},
		seed: "work",
	});
	// $0.97 per run is cheaper, but $1.13 per landed Work is not.
	expect(score.chosen).toBe("example/steady");
	expect(score.choices[2]).toMatchObject({
		expectedCostPerLandedUsd: null,
		pricedAttempts: 0,
		costUnknownReason: "unpriced_results",
	});
	expect(score.summary).toContain(
		"Cost per landed Work: codex example/steady $1.11; codex example/flaky $1.13; codex example/unpriced unknown (none of 10000 results priced).",
	);
});

it("adds a route's own results to its model family's prior", () => {
	const row = (
		tool: string,
		model: string,
		attempts: number,
		wins: number,
	) => ({
		tool,
		model,
		effort: null,
		attempts,
		successes: wins,
		weightedAttempts: attempts,
		weightedSuccesses: wins,
		costMicros: 0,
		pricedAttempts: 0,
	});
	const family = row("codex", "example-astra-1", 4, 4);
	const score = (outcomes: ScoringOutcome[]) =>
		pickRoute({
			choices: [
				{
					key: "new",
					tool: "claude-code",
					model: "example-astra-2",
					effort: null,
				},
			],
			outcomes,
			providers: {},
			seed: "work",
		}).choices[0];
	expect(score([family])).toMatchObject({
		evidenceLevel: "family",
		expectedSuccess: expect.closeTo(5 / 6, 10),
	});
	// Two failures of its own lower both the family prior and the route itself.
	const familyMean = (4 + 1) / (6 + 2);
	expect(
		score([family, row("claude-code", "example-astra-2", 2, 0)]),
	).toMatchObject({
		attempts: 2,
		evidenceLevel: "route",
		expectedSuccess: expect.closeTo((5 * familyMean) / (5 + 2), 10),
	});
});

describe("menu order against picks", () => {
	const choices = [
		{ key: "a", tool: "claude-code", model: "opus", effort: null },
		{ key: "b", tool: "codex", model: null, effort: null },
	].map((choice) => ({ ...choice, attempts: 0, measured: false }));
	const decision = (
		id: string,
		chosenKey: string,
		afterAttemptId?: string,
	) => ({
		id,
		workItemId: id,
		workVersion: 1,
		detail: {
			chosenKey,
			afterAttemptId: afterAttemptId ?? null,
			scoring: { chosen: chosenKey, choices, summary: "" },
		},
	});

	it("counts one pick per Work revision and retry and skips shadow requests", () => {
		const rows = [
			decision("1", "a"),
			// The runner asked again while the Work waited: not another pick.
			{ ...decision("1", "b"), id: "again" },
			{ ...decision("1", "a", "failed-attempt"), id: "retry" },
			decision("2", "b"),
			{
				...decision("3", "b"),
				detail: { ...decision("3", "b").detail, shadow: true },
			},
		];
		expect(
			reportRoutePicks(rows).routes.map(({ route, picks }) => [route, picks]),
		).toEqual([
			["claude-code opus", 2],
			["codex", 1],
		]);
	});

	it("reports where picks stood in the menu", () => {
		const report = reportRoutePicks([
			decision("1", "b"),
			decision("2", "b"),
			decision("3", "a"),
		]);
		expect(report).toMatchObject({
			decisions: 3,
			firstInMenu: 1,
			byMenuPosition: { "1": 1, "2": 2 },
			routes: [
				{ route: "codex", picks: 2, share: 0.667, meanMenuPosition: 2 },
				{ route: "claude-code opus", picks: 1, firstInMenu: 1 },
			],
		});
	});
});

it("replays subscription overflow independently across Bedrock and Azure credit pools", () => {
	const now = Date.parse("2026-12-16T12:00:00Z");
	const asOf = "2026-12-16T11:00:00Z";
	const bedrockId = "opencode/amazon-bedrock";
	const azureId = "opencode/azure";
	const providers = { ...effectiveProviders(platformRunnerPolicy) };
	const balance = { asOf, remainingUsd: 90, windowSpentUsd: 0 };
	providers[bedrockId] = {
		...providers[bedrockId]!,
		creditPool: {
			originalUsd: 100,
			expiresAt: "2026-12-31T00:00:00Z",
			budget: { period: "day", usd: 20 },
			balance,
		},
	};
	providers[azureId] = {
		...providers[azureId]!,
		creditPool: {
			originalUsd: 300,
			expiresAt: "2027-01-30T00:00:00Z",
			budget: { period: "week", usd: 35 },
			balance: { ...balance, remainingUsd: 240 },
		},
	};
	const plan = {
		key: "plan",
		tool: "codex",
		model: null,
		effort: null,
		pace: {
			allowanceLeftPercent: 0,
			resetsAt: "2026-12-17T00:00:00Z",
			windowMinutes: 10_080,
		},
	};
	const replay = (
		bedrockBurn: number,
		azureBurn: number,
		includePlan = true,
	) => {
		const routes = [
			{ key: "bedrock", tool: "t3", model: `${bedrockId}/opus`, effort: null },
			{ key: "azure", tool: "opencode", model: "azure/gpt", effort: null },
		].map((route, i) => {
			const id = routeCreditPoolId(providers, route)!;
			const provider = providers[id]!;
			const usd = i ? azureBurn : bedrockBurn;
			return {
				...route,
				creditPool: creditPoolReading(
					id,
					provider.name,
					provider.creditPool!,
					now,
					{ sinceBalanceUsd: usd, inWindowUsd: usd },
				),
			};
		});
		return pickRoute({
			choices: includePlan ? [plan, ...routes] : routes,
			outcomes: [],
			providers,
			now,
			preferConfiguredOrder: true,
		});
	};
	const bedrock = replay(0, 0);
	expect(bedrock.chosen).toBe("bedrock");
	expect(bedrock.choices[0]?.eligible).toBe(false);
	const azure = replay(12, 0);
	expect(azure.chosen).toBe("azure");
	expect(azure.summary).toContain(
		`Amazon Bedrock credit pool ahead of budget (balance ${asOf})`,
	);
	expect(replay(0, 20).chosen).toBe("bedrock");
	expect(replay(12, 20, false).chosen).toBeNull();

	providers[bedrockId]!.creditPool!.balance = {
		...balance,
		asOf: "2026-12-15T11:00:00Z",
	};
	delete providers[azureId]!.creditPool!.balance;
	const unknown = replay(0, 0, false);
	expect(unknown.chosen).toBeNull();
	expect(
		unknown.choices.map(({ creditPool }) => [
			creditPool?.constraint,
			creditPool?.asOf,
			creditPool?.remainingUsd,
		]),
	).toEqual([
		["stale balance", "2026-12-15T11:00:00Z", null],
		["missing balance", null, null],
	]);
});
