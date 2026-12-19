import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vite-plus/test";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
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
	beforeAt: resetAt - 60_000,
	afterAt: resetAt - 30_000,
};

it.each([
	{ after: 30, reported: undefined, estimate: null },
	{ after: 20, reported: 60_000, estimate: 0.06 },
	{ after: 20, reported: -1, estimate: null },
])(
	"records subscription quota at $after% with reported cost $reported",
	async ({ after, reported, estimate }) => {
		const quota = { ...subscription, after };
		expect(
			await attemptRunnerMetrics({} as BaseContext, null, {
				runnerCostBasis: "subscription_share",
				...(reported === undefined ? {} : { runnerCostMicros: reported }),
				runnerSubscription: quota,
				routing: { executor: "t3", model: "example-model", effort: "medium" },
			}),
		).toMatchObject({
			costBasis: "subscription_share",
			estimatedCostUsd: estimate,
			subscription: quota,
			tool: "t3",
			modelId: "example-model",
			effort: "medium",
		});
	},
);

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
		const { db, engine, close } = await createPGliteFacade();
		try {
			await engine.exec(`
				CREATE TABLE organizations (id text PRIMARY KEY);
				INSERT INTO organizations VALUES ('org-priced'), ('org-platform');
				CREATE TABLE provider_model_rate_versions (
					id text PRIMARY KEY,
					provider text NOT NULL,
					model_id text NOT NULL,
					deployment_scope text NOT NULL,
					input_token_min integer NOT NULL DEFAULT 0,
					input_token_max integer,
					effective_from text NOT NULL,
					input_microusd_per_million bigint NOT NULL,
					output_microusd_per_million bigint NOT NULL,
					cache_read_microusd_per_million bigint NOT NULL,
					cache_write_microusd_per_million bigint NOT NULL,
					currency text NOT NULL,
					evidence_uri text NOT NULL,
					evidence_digest text NOT NULL,
					verified_at text NOT NULL,
					published_at text NOT NULL,
					published_by text NOT NULL,
					change_reason text NOT NULL,
					supersedes_rate_version_id text
				);
			`);
			for (const migration of [
				"20261130122302_runner_policy",
				"20261130220451_runner-policy-reason",
			])
				await engine.exec(
					readFileSync(
						new URL(
							`../../../../packages/db/drizzle-pg/${migration}/migration.sql`,
							import.meta.url,
						),
						"utf8",
					),
				);
			type Rate = Parameters<typeof publishProviderModelRate>[1];
			const publishRate = (
				rate: Pick<Rate, "id" | "deploymentScope"> & Partial<Rate>,
			) =>
				publishProviderModelRate(db, {
					provider: "openai",
					modelId: "fictional-model",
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
			await publishRate({ id: "rate-platform", deploymentScope: "platform" });
			for (const [id, inputTokenMin, inputTokenMax] of [
				["azure-short", 0, 100],
				["azure-long", 100, null],
			] as const)
				await publishRate({
					id,
					inputTokenMin,
					inputTokenMax,
					provider: "azure-openai",
					deploymentScope: "platform",
				});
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
					"acct-gw",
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
			const bedrockModel = "us.anthropic.claude-haiku-5-5";
			for (const [id, account, inputMicrousdPerMillion] of [
				["bedrock-ours", "111111111111", 1_000_000],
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
					AI_GATEWAY_ACCOUNT_ID: "acct-gw",
					AWS_BEDROCK_ACCOUNT_ID: "111111111111",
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

			expect(
				await metricsFor({ usageSamples: [sample] }, "org-priced"),
			).toMatchObject({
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

			const query = vi
				.spyOn(engine, "query")
				.mockRejectedValueOnce(new Error("policy store unavailable"));
			try {
				expect(
					await metricsFor({ usageSamples: [sample] }, "org-priced"),
				).toMatchObject({
					rateVersionIds: ["rate-platform"],
					estimatedCostUsd: 0.000458,
				});
			} finally {
				query.mockRestore();
			}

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
			expect(
				await metricsFor({}, "org-platform", {
					runnerCostBasis: "subscription_share",
				}),
			).toMatchObject({
				costBasis: "subscription_share",
				estimatedCostUsd: null,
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
				rateVersionIds: ["azure-configured"],
				estimatedCostUsd: 0.000558,
			});
			expect(await metricsFor(hostedAzure)).toMatchObject({
				rateVersionIds: ["azure-long"],
				estimatedCostUsd: 0.000458,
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
				estimatedCostUsd: 0.000448,
			});
			expect(
				await metricsFor({
					executor: "t3",
					provider: "opencode",
					model: `amazon-bedrock/${bedrockModel}`,
				}),
			).toMatchObject({
				rateVersionIds: ["bedrock-ours"],
				estimatedCostUsd: 0.000328,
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
		} finally {
			await close();
		}
	});
});
