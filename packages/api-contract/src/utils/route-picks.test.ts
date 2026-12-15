import { describe, expect, it } from "vite-plus/test";
import type { RoutingScore } from "./routing-score";
import { pickRoute, type ScoringChoice } from "./routing-score";
import { countRoutePicks, reportRoutePicks } from "./route-picks";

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

describe("a route's share of recent picks", () => {
	const other = (score: RoutingScore) =>
		menu.find(({ key }) => key !== score.chosen)!.key;

	it("holds back a route past the limit while another can run", () => {
		const free = pick();
		const heavy = new Map([
			[free.chosen!, 60],
			[other(free), 40],
		]);
		const capped = pick(heavy);
		expect(capped.chosen).toBe(other(free));
		expect(capped.summary).toContain("held: 60% of the last 100 picks");
	});

	it("lets a route take everything when the profile limit is off", () => {
		const free = pick();
		const heavy = new Map([[free.chosen!, 90]]);
		expect(pick(heavy, 1).chosen).toBe(free.chosen);
	});

	it("ignores share until there are enough recent picks", () => {
		const free = pick();
		expect(pick(new Map([[free.chosen!, 5]])).chosen).toBe(free.chosen);
	});

	it("still picks a route when every route is over the limit", () => {
		const both = new Map(menu.map(({ key }) => [key, 50]));
		expect(pick(both, 0.1).chosen).not.toBeNull();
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

describe("menu order against picks", () => {
	const choices = [
		{ key: "a", tool: "claude-code", model: "opus", effort: null },
		{ key: "b", tool: "codex", model: null, effort: null },
	].map((choice) => ({ ...choice, attempts: 0, measured: false }));
	const decision = (id: string, chosenKey: string, fingerprint?: string) => ({
		id,
		workItemId: id,
		workVersion: 1,
		fingerprint: fingerprint ?? null,
		detail: {
			chosenKey,
			scoring: { chosen: chosenKey, choices, summary: "" },
		},
	});

	it("counts distinct picks and skips shadow requests", () => {
		const rows = [
			decision("1", "a", "same"),
			{ ...decision("1", "a", "same"), id: "again" },
			decision("2", "b"),
			{
				...decision("3", "b"),
				detail: { ...decision("3", "b").detail, shadow: true },
			},
		];
		expect(countRoutePicks(rows)).toEqual(
			new Map([
				["a", 1],
				["b", 1],
			]),
		);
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
