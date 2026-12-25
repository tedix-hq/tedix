import { expect, it } from "vite-plus/test";
import { platformRunnerPolicy } from "../schemas/runner-policy";
import type { ProviderCreditPool } from "../schemas/runner-providers";
import { creditPoolReading } from "./credit-pool-pacing";
import { countModelPicks, reportRoutePicks } from "./route-picks";
import { pickRoute } from "./routing-score";
import type { ScoringChoice, ScoringOutcome } from "./routing-score-types";
import {
	effectiveProviders,
	routeCreditPoolId,
} from "./runner-provider-resolution";

const route = (
	key: string,
	tool: string,
	model: string | null,
): ScoringChoice => ({ key, tool, model, effort: null });

function outcome(
	{ tool, model, effort }: ScoringChoice,
	attempts: number,
	successes: number,
	costMicros = 0,
	pricedAttempts = 0,
): ScoringOutcome {
	return {
		tool,
		model,
		effort,
		attempts,
		successes,
		weightedAttempts: attempts,
		weightedSuccesses: successes,
		costMicros,
		pricedAttempts,
	};
}

function pick(
	choices: ScoringChoice[],
	options: Partial<Omit<Parameters<typeof pickRoute>[0], "choices">> = {},
) {
	return pickRoute({
		choices,
		outcomes: [],
		providers: {},
		seed: "work",
		...options,
	});
}

const paid = route("paid", "claude-code", "bedrock-opus");
const plan = route("plan", "claude-code", null);

it.each([
	{
		scenario: "holds the leading model over its share",
		counts: [60, 40],
		chosen: "plan",
	},
	{
		scenario: "allows the leader when the cap is off",
		counts: [60, 40],
		cap: 1,
		chosen: "paid",
	},
	{ scenario: "ignores a small pick history", counts: [5, 0], chosen: "paid" },
	{
		scenario: "lets the leader run when every route is capped",
		counts: [50, 50],
		cap: 0.1,
		chosen: "paid",
	},
])("$scenario", ({ counts, cap, chosen }) => {
	const choices = [paid, plan];
	const recentPicks = countModelPicks(
		choices.map(({ tool, model }, index) => ({
			tool,
			model,
			picks: counts[index]!,
		})),
	);
	expect(
		pick(choices, {
			outcomes: [outcome(paid, 100, 90), outcome(plan, 100, 60)],
			recentPicks,
			profile: { defaultRoute: null, routes: [], maxRouteShare: cap },
		}).chosen,
	).toBe(chosen);
});

it("combines the same model's picks across providers before applying the cap", () => {
	const sonnet = "claude-sonnet-5-5";
	const choices = [
		route("bedrock", "t3", `opencode/amazon-bedrock/us.anthropic.${sonnet}`),
		route("plan", "t3", `claudeAgent/${sonnet}`),
		route("azure", "t3", "opencode/azure/gpt-6.2-sol"),
	];
	// Neither Sonnet route exceeds half on its own; together they do.
	const recentPicks = countModelPicks([
		{ tool: "t3", model: choices[0]!.model, picks: 4 },
		{ tool: "t3", model: choices[1]!.model, picks: 3 },
		{ tool: "t3", model: choices[2]!.model, picks: 5 },
	]);
	expect(
		pick(choices, { preferConfiguredOrder: true, recentPicks }).chosen,
	).toBe("azure");
});

const steady = route("steady", "t3", "example/steady");
const cheaper = route("cheaper", "t3", "example/cheaper");

it.each([
	{ successes: 8_600, chosen: "cheaper" },
	{ successes: 7_500, chosen: "steady" },
])(
	"uses broader prices only to favor a route with comparable success ($successes wins)",
	({ successes, chosen }) => {
		expect(
			pick([steady, cheaper], {
				outcomes: [
					outcome(steady, 10_000, 9_000),
					outcome(cheaper, 10_000, successes),
				],
				costOutcomes: [
					outcome(steady, 10, 9, 20_000_000, 10),
					outcome(cheaper, 10, 8, 1_300_000, 10),
				],
			}).chosen,
		).toBe(chosen);
	},
);

it("ranks by cost per landed Work and keeps unpriced results unknown", () => {
	const unpriced = route("unpriced", "t3", "example/unpriced");
	const score = pick([steady, cheaper, unpriced], {
		outcomes: [
			outcome(steady, 10_000, 9_000, 10_000_000_000, 10_000),
			outcome(cheaper, 10_000, 8_600, 9_700_000_000, 10_000),
			outcome(unpriced, 10_000, 5_000),
		],
	});
	// $0.97 per run is cheaper, but more failures make it costlier per landing.
	expect(score.chosen).toBe("steady");
	expect(score.choices.find(({ key }) => key === unpriced.key)).toMatchObject({
		expectedCostPerLandedUsd: null,
		costUnknownReason: "unpriced_results",
	});
});

it("uses family evidence for a new route and weighs its own failures once recorded", () => {
	const newcomer = route("new", "claude-code", "example-astra-2");
	const family = outcome(route("older", "codex", "example-astra-1"), 4, 4);
	const failures = outcome(newcomer, 2, 0);
	const estimate = (outcomes: ScoringOutcome[]) =>
		pick([newcomer], { outcomes }).choices[0]!;
	const cold = estimate([family]);
	const measured = estimate([family, failures]);
	expect(cold.evidenceLevel).toBe("family");
	expect(measured.expectedSuccess).toBeLessThan(cold.expectedSuccess!);
	expect(measured.expectedSuccess).toBeGreaterThan(
		estimate([failures]).expectedSuccess!,
	);
});

it("reports menu position once per Work revision and retry, excluding shadow picks", () => {
	const choices = [paid, plan].map((choice) => ({
		...choice,
		attempts: 0,
		measured: false,
	}));
	const decision = (
		id: string,
		chosenKey: string,
		options: {
			version?: number;
			afterAttemptId?: string;
			shadow?: boolean;
		} = {},
	) => ({
		id,
		workItemId: "work",
		workVersion: options.version ?? 1,
		detail: {
			chosenKey,
			afterAttemptId: options.afterAttemptId ?? null,
			shadow: options.shadow,
			scoring: { chosen: chosenKey, choices, summary: "" },
		},
	});

	expect(
		reportRoutePicks([
			decision("latest", "plan"),
			decision("repeat", "paid"),
			decision("retry", "plan", { afterAttemptId: "failed-attempt" }),
			decision("revised", "paid", { version: 2 }),
			decision("shadow", "paid", { version: 3, shadow: true }),
		]),
	).toMatchObject({
		decisions: 3,
		firstInMenu: 1,
		byMenuPosition: { 1: 1, 2: 2 },
		routes: [
			{ route: "claude-code", picks: 2, share: 0.667, meanMenuPosition: 2 },
			{ route: "claude-code bedrock-opus", picks: 1, firstInMenu: 1 },
		],
	});
});

it("routes subscription overflow only through credit pools with budget and a fresh balance", () => {
	const now = Date.parse("2026-12-16T12:00:00Z");
	const fresh = "2026-12-16T11:00:00Z";
	const stale = "2026-12-15T11:00:00Z";
	const pool = (budget: ProviderCreditPool["budget"]): ProviderCreditPool => ({
		originalUsd: 100,
		expiresAt: "2026-12-31T00:00:00Z",
		budget,
	});
	const available = effectiveProviders(platformRunnerPolicy);
	const providers: typeof available = {
		...available,
		"opencode/amazon-bedrock": {
			...available["opencode/amazon-bedrock"]!,
			creditPool: pool({ period: "day", usd: 20 }),
		},
		"opencode/azure": {
			...available["opencode/azure"]!,
			creditPool: pool({ period: "week", usd: 35 }),
		},
	};
	const subscription = {
		...route("plan", "codex", null),
		pace: {
			allowanceLeftPercent: 0,
			resetsAt: "2026-12-17T00:00:00Z",
			windowMinutes: 10_080,
		},
	};
	const bedrock = route("bedrock", "t3", "opencode/amazon-bedrock/opus");
	const azure = route("azure", "opencode", "azure/gpt");
	const withCredits = (
		choice: ScoringChoice,
		spent: number,
		balanceAt: string | null = fresh,
	) => {
		const id = routeCreditPoolId(providers, choice)!;
		const provider = providers[id]!;
		return {
			...choice,
			creditPool: creditPoolReading(
				id,
				provider.name,
				{
					...provider.creditPool!,
					...(balanceAt && { balance: { asOf: balanceAt, remainingUsd: 90 } }),
				},
				now,
				{ sinceBalanceUsd: spent, inWindowUsd: spent },
			),
		};
	};
	const replay = (choices: ScoringChoice[]) =>
		pick(choices, { providers, now, preferConfiguredOrder: true });
	const bedrockReady = withCredits(bedrock, 0);
	const azureReady = withCredits(azure, 0);
	const bedrockHeld = withCredits(bedrock, 12);
	const azureHeld = withCredits(azure, 20);

	expect(replay([subscription, bedrockReady, azureReady]).chosen).toBe(
		"bedrock",
	);
	expect(replay([subscription, bedrockHeld, azureReady]).chosen).toBe("azure");
	expect(replay([subscription, azureHeld, bedrockReady]).chosen).toBe(
		"bedrock",
	);
	expect(replay([bedrockHeld, azureHeld]).fallback).toBe("no_route");
	expect(
		replay([withCredits(bedrock, 0, stale), withCredits(azure, 0, null)])
			.fallback,
	).toBe("no_route");
});

it("funds an own Bedrock key from the credit pool of its AWS account", () => {
	const account = "111122223333";
	const defaults = effectiveProviders(platformRunnerPolicy);
	const providers = (
		keyAccount: string,
		poolOn = true,
	): ReturnType<typeof effectiveProviders> => ({
		...defaults,
		"key/aws-bedrock": {
			name: "Amazon Bedrock (your key)",
			kind: "api_key",
			enabled: true,
			billing: "Your own key",
			efforts: [],
			models: {},
			apiKey: {
				vendor: "aws-bedrock",
				region: "us-east-1",
				accountId: keyAccount,
				secretRef: "PROVIDER_KEY_AWS_BEDROCK",
			},
		},
		"opencode/amazon-bedrock": {
			...defaults["opencode/amazon-bedrock"]!,
			enabled: poolOn,
			creditPool: {
				originalUsd: 100,
				expiresAt: "2026-12-31T00:00:00Z",
				awsAccountId: account,
			},
		},
	});
	const model = "us.anthropic.claude-haiku-5-5";
	const offered = { tool: "opencode", model: `key/aws-bedrock/${model}` };
	const settled = { tool: "opencode", model, provider: "key/aws-bedrock" };
	for (const row of [offered, settled]) {
		expect(routeCreditPoolId(providers(account), row)).toBe(
			"opencode/amazon-bedrock",
		);
		expect(routeCreditPoolId(providers("444455556666"), row)).toBeUndefined();
		// A provider that is off keeps a balance nobody refreshes.
		expect(routeCreditPoolId(providers(account, false), row)).toBeUndefined();
	}
});
