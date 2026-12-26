import { describe, expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { appendRunnerPolicyRevision } from "@tedix/db/queries/runner-policy";
import { publishProviderModelRate } from "@tedix/db/queries/billing/provider-model-rates";
import {
	estimateLaneUsage,
	subscriptionAttemptUnitCostUsd,
} from "./lane-telemetry";
import { attemptRunnerMetrics } from "./attempt-runner-metrics";
import type { BaseContext } from "../rpc/orpc";
import type { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type * as z from "zod";

const rates = [
	{
		id: "short",
		modelId: "fictional-model",
		inputTokenMin: 0,
		inputTokenMax: 100,
		inputMicrousdPerMillion: 2_000_000,
		cacheReadMicrousdPerMillion: 100_000,
		cacheWriteMicrousdPerMillion: 2_500_000,
		outputMicrousdPerMillion: 10_000_000,
	},
	{
		id: "long",
		modelId: "fictional-model",
		inputTokenMin: 100,
		inputTokenMax: null,
		inputMicrousdPerMillion: 4_000_000,
		cacheReadMicrousdPerMillion: 200_000,
		cacheWriteMicrousdPerMillion: 5_000_000,
		outputMicrousdPerMillion: 15_000_000,
	},
] as Parameters<typeof estimateLaneUsage>[1];
const shortSample = {
	model: "fictional-model",
	input: 90,
	cached: 80,
	output: 10,
	reasoning: 5,
	cacheWrite: 0,
};
const longSample = { ...shortSample, input: 100 };
const mixedTiers = {
	usage: { input: 190, cached: 160, output: 20, reasoning: 10 },
	usageSamples: [shortSample, longSample],
};

const resetAt = Date.parse("2026-11-30T05:00:00Z");
const subscription = {
	window: "primary",
	windowMinutes: 300,
	monthlyPriceUsd: 144,
	resetAt,
	before: 20,
	after: 20,
	beforeAt: resetAt - 60_000,
	afterAt: resetAt - 30_000,
};

it.each([
	{ reported: 60_000, estimate: 0.06 },
	{ reported: -1, estimate: null },
])(
	"records subscription quota and validates reported cost $reported",
	async ({ reported, estimate }) => {
		expect(
			await attemptRunnerMetrics({} as BaseContext, null, {
				runnerCostBasis: "subscription_share",
				runnerCostMicros: reported,
				runnerSubscription: subscription,
				routing: { executor: "t3", model: "example-model", effort: "medium" },
			}),
		).toMatchObject({
			costBasis: "subscription_share",
			estimatedCostUsd: estimate,
			subscription,
			tool: "t3",
			modelId: "example-model",
			effort: "medium",
		});
	},
);

it("recovers missing terminal totals from valid samples ahead of a partial heartbeat", async () => {
	const metrics = (usageSamples: typeof mixedTiers.usageSamples) =>
		attemptRunnerMetrics({} as BaseContext, null, {
			runnerCostBasis: "subscription_share",
			runnerMetrics: {
				usage: { input: 10, output: 1, cached: 0, reasoning: 0 },
			},
			runnerTelemetry: { usage: null, usageSamples },
		});
	expect(await metrics(mixedTiers.usageSamples)).toMatchObject({
		usage: mixedTiers.usage,
		tokensIn: 190,
		tokensOut: 20,
		estimatedCostUsd: null,
	});
	expect(await metrics([{ ...shortSample, cached: 91 }])).toMatchObject({
		tokensIn: 10,
		tokensOut: 1,
	});
});

it("allocates the subscription price over recent attempts", () => {
	expect(
		subscriptionAttemptUnitCostUsd(
			{
				basis: "subscription_share",
				monthlyPriceUsd: 200,
				windowMinutes: 10_080,
			},
			{ recentAttempts14d: 640 },
		),
	).toBe(0.1458);
});

describe("lane list-price estimates", () => {
	it("requires request evidence when turn totals reach a higher tier", () => {
		const options = { aggregateByDefault: true, allowBaseTierFallback: true };
		const usage = { input: 180, cached: 160, output: 20, reasoning: 10 };
		const sample = { ...shortSample, ...usage };
		for (const usageSamples of [
			undefined,
			[sample],
			[{ ...sample, granularity: "aggregate" as const }],
		]) {
			expect(
				estimateLaneUsage(
					{ model: sample.model, usage, usageSamples },
					rates,
					options,
				),
			).toMatchObject({
				costUsd: null,
				costReason: "missing_request_usage",
				rateVersionIds: [],
			});
		}
		expect(
			estimateLaneUsage(
				{ usage, usageSamples: [shortSample, shortSample] },
				rates,
				options,
			),
		).toMatchObject({ costUsd: 0.000256, rateVersionIds: ["short"] });
		expect(
			estimateLaneUsage(
				{
					...mixedTiers,
					usageSamples: mixedTiers.usageSamples.map((s) => ({
						...s,
						granularity: "request" as const,
					})),
				},
				rates,
				options,
			),
		).toMatchObject({ costUsd: 0.000374, rateVersionIds: ["short", "long"] });
	});

	it("aggregates different request tiers without double-counting token subsets", () => {
		expect(estimateLaneUsage(mixedTiers, rates)).toMatchObject({
			costUsd: 0.000374,
			rateVersionId: null,
			rateVersionIds: ["short", "long"],
		});
	});
	it("prices one-hour cache writes and web searches separately from other tokens", () => {
		const usage = { input: 90, cached: 10, output: 10, reasoning: 5 };
		const estimate = estimateLaneUsage(
			{
				usage,
				usageSamples: [
					{
						...shortSample,
						...usage,
						cacheWrite: 30,
						cacheWrite1h: 20,
						cacheWrite5m: 10,
						webSearchRequests: 2,
						webFetchRequests: 1,
					},
				],
			},
			rates,
		);
		expect(estimate.costUsd).toBe(0.020306);
		expect(estimate.costTypeSegments).toEqual({
			input: 0.0001,
			cacheRead: 0.000001,
			cacheWrite: 0.000105,
			output: 0.0001,
			webSearch: 0.02,
		});
	});
	it.each<[string, ...Parameters<typeof estimateLaneUsage>]>([
		[
			"incomplete samples",
			{ ...mixedTiers, usageSamples: [shortSample] },
			rates,
		],
		[
			"unknown model",
			{
				...mixedTiers,
				usageSamples: [shortSample, { ...longSample, model: "unknown" }],
			},
			rates,
		],
		[
			"invalid token partition",
			{
				usage: { input: 90, cached: 95, output: 10, reasoning: 5 },
				usageSamples: [{ ...shortSample, cached: 95 }],
			},
			rates,
		],
		["overlapping rates", mixedTiers, [...rates, rates[0]!]],
	])("leaves %s unpriced", (_name, observed, availableRates) => {
		expect(estimateLaneUsage(observed, availableRates).costUsd).toBeNull();
	});

	it("records settlement metrics and prices them within the organization and account scopes", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		try {
			await engine.exec(`
				INSERT INTO organizations (id, name, slug)
				VALUES ('org-priced', 'Priced', 'priced'), ('org-platform', 'Platform', 'platform');
			`);
			const gatewayAccount = "acct-gw";
			const bedrockAccount = "111111111111";
			const bedrockModel = "us.anthropic.claude-haiku-5-5";
			type Rate = Parameters<typeof publishProviderModelRate>[1];
			const publishRate = (rate: Pick<Rate, "id"> & Partial<Rate>) =>
				publishProviderModelRate(db, {
					provider: "openai",
					modelId: "fictional-model",
					deploymentScope: "platform",
					effectiveFrom: "2026-10-01T00:00:00.000Z",
					inputMicrousdPerMillion: 2_000_000,
					cacheReadMicrousdPerMillion: 100_000,
					cacheWriteMicrousdPerMillion: 2_500_000,
					outputMicrousdPerMillion: 10_000_000,
					currency: "USD",
					evidenceUri: "https://example.invalid/rates",
					evidenceDigest: "sha256:0123456789abcdef",
					verifiedAt: "2026-09-01T00:00:00.000Z",
					publishedAt: "2026-09-01T00:00:00.000Z",
					publishedBy: "test",
					changeReason: "fixture",
					...rate,
				});
			await publishRate({
				id: "rate-org-scope",
				deploymentScope: "org-negotiated-scope",
				inputMicrousdPerMillion: 1_000_000,
			});
			await publishRate({ id: "rate-platform" });
			await publishRate({ id: "azure-platform", provider: "azure-openai" });
			await publishRate({
				id: "azure-configured",
				provider: "azure-openai",
				deploymentScope: "fictional-azure-deployment",
				inputMicrousdPerMillion: 3_000_000,
			});
			await publishRate({
				id: "azure-deployment",
				provider: "azure-openai",
				modelId: "deployment-only-model",
				deploymentScope: JSON.stringify([
					"azure-openai",
					gatewayAccount,
					"gateway",
					"https://endpoint.invalid",
					"deployment-only-model",
				]),
			});
			await publishRate({
				id: "rate-other-org",
				modelId: "other-org-only-model",
				deploymentScope: "org_other",
			});
			for (const [id, account, inputMicrousdPerMillion] of [
				["bedrock-ours", bedrockAccount, 1_000_000],
				["bedrock-other-account", "222222222222", 9_000_000],
			] as const)
				await publishRate({
					id,
					provider: "aws-bedrock",
					modelId: bedrockModel,
					deploymentScope: JSON.stringify([
						"aws-bedrock",
						account,
						"us-east-1",
						bedrockModel,
					]),
					inputMicrousdPerMillion,
				});
			await publishRate({
				id: "vertex-global",
				provider: "google-vertex",
				modelId: "gemini-4-neon",
				deploymentScope: "global-standard",
				inputMicrousdPerMillion: 3_000_000,
				cacheReadMicrousdPerMillion: 150_000,
				outputMicrousdPerMillion: 15_000_000,
			});
			await appendRunnerPolicyRevision(db, {
				organizationId: "org-priced",
				expectedRevision: 0,
				updatedAt: "2026-11-01T00:00:00.000Z",
				updatedBy: "owner",
				policy: {
					runners: ["codex"],
					routing: {
						version: 1,
						nearLimitPercent: 10,
						signalMaxAgeMs: 300_000,
						attemptPricing: {
							t3: {
								basis: "subscription_share",
								monthlyPriceUsd: 200,
								windowMinutes: 10_080,
							},
							"t3/opencode/azure/fictional-model": {
								basis: "metered_rate",
								rateScope: "fictional-azure-deployment",
							},
							"codex/openai": {
								basis: "metered_rate",
								rateScope: "org-negotiated-scope",
							},
						},
						rules: [
							{ name: "default", tags: [], sizes: [], risks: [], routes: [] },
						],
					},
				},
			});
			const context = {
				db,
				env: {
					CORE_STORE: "postgres",
					TEDIX_FLEET_AUTHORITY_MODE: "co-located",
					AI_GATEWAY_ACCOUNT_ID: gatewayAccount,
					AWS_BEDROCK_ACCOUNT_ID: bedrockAccount,
				},
			} as unknown as BaseContext;
			type Telemetry = z.output<typeof LaneTelemetryInputSchema>;
			const usage = { input: 200, cached: 80, output: 20, reasoning: 5 };
			const sample = { model: "fictional-model", ...usage, cacheWrite: 20 };
			const runnerTelemetry: Telemetry = {
				executor: "codex",
				model: "fictional-model",
				provider: "openai",
				reasoningEffort: "high",
				brief: "",
				finalMessage: "",
				startedAt: "2026-11-15T10:00:00.000Z",
				finishedAt: "2026-11-15T10:05:00.000Z",
				heartbeatAt: "2026-11-15T10:05:00.000Z",
				outcome: "succeeded",
				tools: { read_file: 4, edit_file: 2 },
				usage,
				shas: [],
				workItems: [],
				corrections: [],
				source: "wrapper",
			};

			const metricsFor = (
				telemetry: Partial<Telemetry>,
				organizationId = "org-platform",
				metadata: Parameters<typeof attemptRunnerMetrics>[2] = {},
			) =>
				attemptRunnerMetrics(
					context,
					null,
					{
						...metadata,
						runnerTelemetry: { ...runnerTelemetry, ...telemetry },
					},
					organizationId,
				);

			const sampledUsage = { usageSamples: [sample] };
			expect(await metricsFor(sampledUsage, "org-priced")).toMatchObject({
				costBasis: "metered_rate",
				rateVersionIds: ["rate-org-scope"],
				estimatedCostUsd: 0.000358,
				tokensIn: 200,
				tokensOut: 20,
				cachedTokens: 80,
				reasoningTokens: 5,
				cacheWriteTokens: 20,
				tools: { read_file: 4, edit_file: 2 },
			});

			// Aggregate-only Codex reports can still use the platform rate.
			expect(
				await metricsFor({
					executor: "t3",
					provider: "codex",
					model: "codex/fictional-model",
				}),
			).toMatchObject({
				rateVersionIds: ["rate-platform"],
				estimatedCostUsd: 0.000448,
			});
			// Tedix already metered these calls, so the counts carry no price.
			expect(
				await metricsFor(sampledUsage, "org-priced", {
					routing: { executor: "tedi" },
				}),
			).toMatchObject({ tokensIn: 200, tokensOut: 20, estimatedCostUsd: null });
			// Quota growth and available token prices don't imply a reported charge.
			const growingQuota = { ...subscription, after: 30 };
			expect(
				await metricsFor({}, "org-platform", {
					runnerCostBasis: "subscription_share",
					runnerSubscription: growingQuota,
				}),
			).toMatchObject({
				costBasis: "subscription_share",
				estimatedCostUsd: null,
				subscription: growingQuota,
			});

			const hostedAzure: Partial<Telemetry> = {
				executor: "t3",
				provider: "opencode",
				model: "azure/fictional-model",
				usageSamples: [{ ...sample, model: "azure/fictional-model" }],
			};
			expect(
				await metricsFor(hostedAzure, "org-priced", {
					runnerCostBasis: "subscription_share",
					runnerCostMicros: 300_000,
				}),
			).toMatchObject({
				costBasis: "metered_rate",
				pricingVersion: 2,
				rateVersionIds: ["azure-configured"],
				estimatedCostUsd: 0.000558,
			});
			expect(await metricsFor(hostedAzure)).toMatchObject({
				rateVersionIds: ["azure-platform"],
			});

			// A prefixed model can identify the gateway deployment without a provider field.
			const { provider: _provider, ...noProviderTelemetry } = runnerTelemetry;
			expect(
				await attemptRunnerMetrics(
					context,
					null,
					{
						runnerTelemetry: {
							...noProviderTelemetry,
							executor: "t3",
							model: "azure/deployment-only-model",
						},
					},
					"org-platform",
				),
			).toMatchObject({
				rateVersionIds: ["azure-deployment"],
			});
			expect(
				await metricsFor({
					executor: "t3",
					provider: "opencode",
					model: `amazon-bedrock/${bedrockModel}`,
				}),
			).toMatchObject({
				rateVersionIds: ["bedrock-ours"],
			});
			expect(await metricsFor({ model: "other-org-only-model" })).toMatchObject(
				{
					costBasis: "unknown",
					estimatedCostUsd: null,
				},
			);

			// An expired attempt with only heartbeat metrics can still be priced.
			expect(
				await attemptRunnerMetrics(
					context,
					null,
					{
						routing: {
							executor: "opencode",
							modelProvider: "google-vertex",
						},
						runnerMetrics: {
							modelId: "gemini-4-neon",
							usage: { input: 200, cached: 100, output: 20, reasoning: 0 },
						},
					},
					"org-platform",
				),
			).toMatchObject({
				harness: "opencode",
				modelId: "gemini-4-neon",
				rateVersionIds: ["vertex-global"],
				estimatedCostUsd: 0.000615,
			});

			// An unavailable policy store must not block settlement.
			await engine.exec(
				"ALTER TABLE runner_policy_revisions RENAME TO unavailable_policy_revisions",
			);
			expect(await metricsFor(sampledUsage, "org-priced")).toMatchObject({
				rateVersionIds: ["rate-platform"],
				estimatedCostUsd: 0.000458,
			});
		} finally {
			await close();
		}
	});
});
