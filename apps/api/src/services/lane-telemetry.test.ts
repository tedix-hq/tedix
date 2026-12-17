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
const sample = {
	model: "fictional-model",
	input: 90,
	cached: 80,
	output: 10,
	reasoning: 5,
	cacheWrite: 0,
};
const input = {
	usage: { input: 180, cached: 160, output: 20, reasoning: 10 },
	usageSamples: [sample, sample],
} as z.output<typeof LaneTelemetryInputSchema>;

it("preserves quota movement for allocation across runs", async () => {
	const resetAt = Date.parse("2026-11-30T05:00:00Z");
	const subscription = {
		window: "primary",
		windowMinutes: 300,
		monthlyPriceUsd: 144,
		resetAt,
		before: 20,
		after: 30,
		beforeAt: resetAt - 60_000,
		afterAt: resetAt - 30_000,
	};
	const metrics = await attemptRunnerMetrics({} as BaseContext, null, {
		runnerCostBasis: "subscription_share",
		runnerSubscription: subscription,
		routing: {
			executor: "t3",
			model: "example-model",
			effort: "medium",
		},
	});
	expect(metrics).toMatchObject({
		costBasis: "subscription_share",
		subscription,
		tool: "t3",
		modelId: "example-model",
		effort: "medium",
	});
	expect(metrics.estimatedCostUsd).toBeNull();
});

it("retains a subscription estimate reported in micros when the quota did not move", async () => {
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
	const metrics = await attemptRunnerMetrics({} as BaseContext, null, {
		runnerCostBasis: "subscription_share",
		runnerCostMicros: 60_000,
		runnerSubscription: subscription,
	});
	expect(metrics).toMatchObject({
		costBasis: "subscription_share",
		estimatedCostUsd: 0.06,
		subscription,
	});
	expect(
		await attemptRunnerMetrics({} as BaseContext, null, {
			runnerCostBasis: "subscription_share",
			runnerCostMicros: -1,
		}),
	).toMatchObject({
		costBasis: "subscription_share",
		estimatedCostUsd: null,
	});
});

describe("lane list-price estimates", () => {
	it("tiers each request and counts cached/reasoning subsets exactly once", () => {
		expect(estimateLaneUsage(input, rates)).toMatchObject({
			costUsd: 0.000256,
			rateVersionId: "short",
			rateVersionIds: ["short"],
		});
	});
	it("selects long context only for requests across the boundary", () => {
		const usage = { input: 100, cached: 80, output: 10, reasoning: 5 };
		expect(
			estimateLaneUsage(
				{ ...input, usage, usageSamples: [{ ...sample, ...usage }] },
				rates,
			),
		).toMatchObject({
			costUsd: 0.000246,
			rateVersionId: "long",
			rateVersionIds: ["long"],
		});
	});
	it("prices one-hour cache writes and web searches separately from other tokens", () => {
		const usage = { input: 90, cached: 10, output: 10, reasoning: 5 };
		const estimate = estimateLaneUsage(
			{
				...input,
				usage,
				usageSamples: [
					{
						...sample,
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
	it("leaves incomplete samples, unknown models, overlapping rates and invalid partitions unpriced", () => {
		for (const observed of [
			{ ...input, usageSamples: [sample] },
			{ ...input, usageSamples: [sample, { ...sample, model: "unknown" }] },
			{
				...input,
				usage: { input: 180, cached: 190, output: 20, reasoning: 10 },
				usageSamples: [
					{ ...sample, cached: 95 },
					{ ...sample, cached: 95 },
				],
			},
		])
			expect(estimateLaneUsage(observed, rates).costUsd).toBeNull();
		expect(estimateLaneUsage(input, [...rates, rates[0]!]).costUsd).toBeNull();
	});

	it("prices runner settlement from org attemptPricing and governed platform rates while preserving tool and token subsets", async () => {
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
			const baseRate = {
				provider: "openai",
				modelId: "fictional-model",
				effectiveFrom: "2026-10-01T00:00:00.000Z",
				cacheReadMicrousdPerMillion: 100_000,
				cacheWriteMicrousdPerMillion: 2_500_000,
				outputMicrousdPerMillion: 10_000_000,
				currency: "USD" as const,
				evidenceUri: "https://example.invalid/rates",
				evidenceDigest: "sha256:0123456789abcdef",
				verifiedAt: "2026-09-01T00:00:00.000Z",
				publishedAt: "2026-09-01T00:00:00.000Z",
				publishedBy: "test",
				changeReason: "fixture",
			};
			await publishProviderModelRate(db, {
				...baseRate,
				id: "rate-org-scope",
				deploymentScope: "org-negotiated-scope",
				inputMicrousdPerMillion: 1_000_000,
			});
			await publishProviderModelRate(db, {
				...baseRate,
				id: "rate-platform",
				deploymentScope: "platform",
				inputMicrousdPerMillion: 2_000_000,
			});
			for (const [id, inputTokenMin, inputTokenMax] of [
				["azure-short", 0, 100],
				["azure-long", 100, null],
			] as const)
				await publishProviderModelRate(db, {
					...baseRate,
					id,
					inputTokenMin,
					inputTokenMax,
					provider: "azure-openai",
					deploymentScope: "platform",
					inputMicrousdPerMillion: 2_000_000,
				});
			await publishProviderModelRate(db, {
				...baseRate,
				id: "azure-configured",
				provider: "azure-openai",
				deploymentScope: "fictional-azure-deployment",
				inputMicrousdPerMillion: 3_000_000,
			});
			await publishProviderModelRate(db, {
				...baseRate,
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
				inputMicrousdPerMillion: 2_000_000,
			});
			await publishProviderModelRate(db, {
				...baseRate,
				id: "rate-other-org",
				modelId: "other-org-only-model",
				deploymentScope: "org_other",
				inputMicrousdPerMillion: 1_000_000,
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
				},
			} as unknown as BaseContext;
			const runnerTelemetry = {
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
				usage: { input: 200, cached: 80, output: 20, reasoning: 5 },
				usageSamples: [
					{
						model: "fictional-model",
						input: 200,
						cached: 80,
						output: 20,
						reasoning: 5,
						cacheWrite: 20,
					},
				],
				shas: [],
				workItems: [],
				corrections: [],
				source: "wrapper",
			};

			const query = vi.spyOn(engine, "query");
			const orgScoped = await attemptRunnerMetrics(
				context,
				null,
				{ runnerTelemetry },
				"org-priced",
			);
			expect(
				query.mock.calls.filter(([sql]) =>
					sql.includes('from "runner_policy_revisions"'),
				),
			).toHaveLength(1);
			expect(orgScoped).toMatchObject({
				costBasis: "metered_rate",
				rateVersionIds: ["rate-org-scope"],
				tokensIn: 200,
				tokensOut: 20,
				cachedTokens: 80,
				reasoningTokens: 5,
				cacheWriteTokens: 20,
				tools: { read_file: 4, edit_file: 2 },
			});
			// 100 uncached * $1/M + 80 cached * $0.10/M + 20 cacheWrite * $2.50/M + 20 output * $10/M = 358 microUSD
			expect(orgScoped.estimatedCostUsd).toBe(0.000358);

			query.mockRejectedValueOnce(new Error("policy store unavailable"));
			expect(
				await attemptRunnerMetrics(
					context,
					null,
					{ runnerTelemetry },
					"org-priced",
				),
			).toMatchObject({
				costBasis: "metered_rate",
				rateVersionIds: ["rate-platform"],
			});
			query.mockRestore();

			const platformFallback = await attemptRunnerMetrics(
				context,
				null,
				{
					runnerTelemetry: {
						...runnerTelemetry,
						usageSamples: undefined,
					},
				},
				"org-platform",
			);
			expect(platformFallback).toMatchObject({
				costBasis: "metered_rate",
				rateVersionIds: ["rate-platform"],
				cachedTokens: 80,
				reasoningTokens: 5,
				cacheWriteTokens: 0,
				tools: { read_file: 4, edit_file: 2 },
			});
			// 120 uncached * $2/M + 80 cached * $0.10/M + 20 output * $10/M = 448 microUSD
			expect(platformFallback.estimatedCostUsd).toBe(0.000448);

			const t3Alias = await attemptRunnerMetrics(
				context,
				null,
				{
					runnerTelemetry: {
						...runnerTelemetry,
						executor: "t3",
						provider: "codex",
						model: "codex/fictional-model",
						usageSamples: undefined,
					},
				},
				"org-platform",
			);
			expect(t3Alias).toMatchObject({
				costBasis: "metered_rate",
				rateVersionIds: ["rate-platform"],
				estimatedCostUsd: 0.000448,
			});
			expect(
				await attemptRunnerMetrics(
					context,
					null,
					{
						runnerTelemetry: {
							...runnerTelemetry,
							executor: "opencode",
							provider: "azure",
							model: "azure/fictional-model",
						},
					},
					"org-platform",
				),
			).toMatchObject({
				costBasis: "metered_rate",
				rateVersionIds: ["azure-long"],
			});
			expect(
				await attemptRunnerMetrics(
					context,
					null,
					{
						runnerCostBasis: "subscription_share",
						runnerTelemetry: { ...runnerTelemetry, usageSamples: undefined },
					},
					"org-platform",
				),
			).toMatchObject({
				costBasis: "subscription_share",
				rateVersionIds: [],
				estimatedCostUsd: null,
			});
			const hostedAzure = {
				...runnerTelemetry,
				executor: "t3",
				provider: "opencode",
				model: "azure/fictional-model",
				usageSamples: runnerTelemetry.usageSamples.map((sample) => ({
					...sample,
					model: "azure/fictional-model",
				})),
			};
			expect(
				await attemptRunnerMetrics(
					context,
					null,
					{
						runnerCostBasis: "subscription_share",
						runnerCostMicros: 300_000,
						runnerTelemetry: hostedAzure,
					},
					"org-priced",
				),
			).toMatchObject({
				costBasis: "metered_rate",
				rateVersionIds: ["azure-configured"],
				estimatedCostUsd: 0.000558,
			});
			expect(
				await attemptRunnerMetrics(
					context,
					null,
					{ runnerTelemetry: hostedAzure },
					"org-platform",
				),
			).toMatchObject({
				costBasis: "metered_rate",
				rateVersionIds: ["azure-long"],
				estimatedCostUsd: 0.000458,
			});
			// Telemetry that omits provider but prefixes the model ("azure/x") prices
			// against the account's gateway-deployment rates when no scope is carried.
			const gatewayAccountContext = {
				db,
				env: {
					CORE_STORE: "postgres",
					TEDIX_FLEET_AUTHORITY_MODE: "co-located",
					AI_GATEWAY_ACCOUNT_ID: "acct-gw",
				},
			} as unknown as BaseContext;
			const { provider: _provider, ...noProviderTelemetry } = runnerTelemetry;
			const noProviderMetrics = await attemptRunnerMetrics(
				gatewayAccountContext,
				null,
				{
					runnerTelemetry: {
						...noProviderTelemetry,
						executor: "t3",
						model: "azure/deployment-only-model",
						usageSamples: undefined,
					},
				},
				"org-platform",
			);
			expect(noProviderMetrics).toMatchObject({
				costBasis: "metered_rate",
				rateVersionIds: ["azure-deployment"],
				estimatedCostUsd: 0.000448,
			});
			// OpenCode "amazon-bedrock/..." prices against the AWS account's Bedrock rate.
			for (const [id, account, inputMicrousdPerMillion] of [
				["bedrock-ours", "111111111111", 1_000_000],
				["bedrock-other-account", "222222222222", 9_000_000],
			] as const)
				await publishProviderModelRate(db, {
					...baseRate,
					id,
					provider: "aws-bedrock",
					modelId: "us.anthropic.claude-haiku-5-5",
					deploymentScope: JSON.stringify([
						"aws-bedrock",
						account,
						"us-east-1",
						"us.anthropic.claude-haiku-5-5",
					]),
					inputMicrousdPerMillion,
				});
			expect(
				await attemptRunnerMetrics(
					{
						db,
						env: {
							...gatewayAccountContext.env,
							AWS_BEDROCK_ACCOUNT_ID: "111111111111",
						},
					} as unknown as BaseContext,
					null,
					{
						runnerTelemetry: {
							...runnerTelemetry,
							executor: "t3",
							provider: "opencode",
							model: "amazon-bedrock/us.anthropic.claude-haiku-5-5",
							usageSamples: undefined,
						},
					},
					"org-platform",
				),
			).toMatchObject({
				costBasis: "metered_rate",
				rateVersionIds: ["bedrock-ours"],
				// 120 uncached * $1/M + 80 cached * $0.10/M + 20 output * $10/M = 328 microUSD
				estimatedCostUsd: 0.000328,
			});
			// A rate scoped to another organization never prices this one.
			expect(
				await attemptRunnerMetrics(
					context,
					null,
					{
						runnerTelemetry: {
							...runnerTelemetry,
							model: "other-org-only-model",
							usageSamples: undefined,
						},
					},
					"org-platform",
				),
			).toMatchObject({ costBasis: "unknown" });
			// Expired closeouts with only heartbeat runnerMetrics price metered models,
			// and google-vertex rates with deploymentScope "global-standard" match.
			await publishProviderModelRate(db, {
				...baseRate,
				id: "vertex-global",
				provider: "google-vertex",
				modelId: "gemini-4-neon",
				deploymentScope: "global-standard",
				inputMicrousdPerMillion: 3_000_000,
				cacheReadMicrousdPerMillion: 150_000,
				outputMicrousdPerMillion: 15_000_000,
			});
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
				costBasis: "metered_rate",
				rateVersionIds: ["vertex-global"],
				// 100 uncached * $3/M + 100 cached * $0.15/M + 20 output * $15/M = 615 microUSD
				estimatedCostUsd: 0.000615,
			});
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
		} finally {
			await close();
		}
	});
});
