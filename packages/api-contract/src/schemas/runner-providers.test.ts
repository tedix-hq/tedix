import { describe, expect, it } from "vite-plus/test";
import type * as z from "zod";
import {
	RUNNER_POLICY_MAX_MODELS_PER_PROVIDER,
	RUNNER_POLICY_MAX_PROVIDERS,
	RunnerProviderApiKeySchema,
	RunnerProviderGatewaySchema,
	awsRegionError,
	azureEndpointError,
} from "./runner-providers";
import {
	organizationRunnerPolicySchema,
	platformRunnerPolicy,
	setRunnerPolicyInputSchema,
} from "./runner-policy";
import { testProviderKeyInputSchema } from "./runner-provider-io";

const gateway = (baseUrl: string) =>
	RunnerProviderGatewaySchema.safeParse({
		type: "openai-compatible",
		baseUrl,
		keySecretRef: "GATEWAY_KEY",
	});

describe("RunnerProviderGatewaySchema", () => {
	it("rejects gateway addresses with secrets or blocked hosts", () => {
		expect(gateway("https://gateway.example.com/v1").success).toBe(true);
		for (const baseUrl of [
			"https://user@gateway.example.com/v1",
			"https://user:secret@gateway.example.com/v1",
			"https://gateway.example.com/v1?api_key=secret",
			"https://gateway.example.com/v1#secret",
			"https://10.0.0.1/v1",
			"https://foo.internal/v1",
			"https://localhost/v1",
			"https://api.tedix.dev/v1",
		]) {
			expect(gateway(baseUrl).success, baseUrl).toBe(false);
		}
	});

	it("checks Cloudflare AI Gateway ids", () => {
		const cloudflare = (accountId: string, gatewayId: string) =>
			RunnerProviderGatewaySchema.safeParse({
				type: "cloudflare-ai-gateway",
				accountId,
				gatewayId,
				tokenSecretRef: "GATEWAY_KEY",
			});
		const account = "0123456789abcdef0123456789abcdef";
		expect(cloudflare(account, "my-gw").success).toBe(true);
		expect(cloudflare("abc", "my-gw").success).toBe(false);
		expect(cloudflare(account, "My Gateway").success).toBe(false);
	});
});

describe("provider key field checks", () => {
	it("accepts only lowercase AWS regions", () => {
		expect(awsRegionError("us-east-1")).toBeNull();
		expect(awsRegionError("US-East-1")).toBeTruthy();
	});

	it("accepts only Azure OpenAI resource addresses", () => {
		expect(azureEndpointError("https://x.openai.azure.com")).toBeNull();
		expect(azureEndpointError("https://x.openai.azure.com/")).toBeNull();
		for (const bad of [
			"https://foo.openai.azure.com/openai/v1",
			"https://foo.openai.azure.com/?api-version=1",
			"https://foo.openai.azure.com#frag",
			"https://x.example.com",
			"https://x.openai.azure.com.evil.test",
			"http://x.openai.azure.com",
			"https://x.openai.azure.com:444",
			"x.openai.azure.com",
		])
			expect(azureEndpointError(bad), bad).toBeTruthy();
		expect(
			RunnerProviderApiKeySchema.safeParse({
				vendor: "azure-openai",
				endpoint: "https://x.example.com",
				deployment: "gpt",
				secretRef: "AZURE_KEY",
			}).success,
		).toBe(false);
	});
});

describe("provider account IDs on save and test", () => {
	const policyWithKey = (
		apiKey: z.input<typeof RunnerProviderApiKeySchema>,
	) => ({
		...platformRunnerPolicy,
		providers: {
			test: {
				name: "Test provider",
				kind: "api_key",
				enabled: true,
				billing: "Own key",
				apiKey,
				efforts: [],
				models: {},
			},
		},
	});
	const validateKey = (apiKey: z.input<typeof RunnerProviderApiKeySchema>) => ({
		test: testProviderKeyInputSchema.safeParse({ apiKey }),
		save: setRunnerPolicyInputSchema.safeParse({
			expectedRevision: 0,
			policy: policyWithKey(apiKey),
		}),
	});

	it("requires a 32-character hexadecimal Workers AI account ID", () => {
		const key = { vendor: "workers-ai" as const, secretRef: "WORKERS_AI_KEY" };
		for (const accountId of [undefined, "abc", "g".repeat(32)]) {
			const { save, test } = validateKey({ ...key, accountId });
			expect(test.error?.issues).toMatchObject([
				{ path: ["apiKey", "accountId"] },
			]);
			expect(save.error?.issues).toMatchObject([
				{ path: ["policy", "providers", "test", "apiKey", "accountId"] },
			]);
		}
		const { save, test } = validateKey({
			...key,
			accountId: "0123456789abcdef0123456789ABCDEF",
		});
		expect(test.success).toBe(true);
		expect(save.success).toBe(true);
	});

	it("still reads stored policies with a legacy Workers AI account ID", () => {
		const policy = policyWithKey({
			vendor: "workers-ai",
			accountId: "abc",
			secretRef: "WORKERS_AI_KEY",
		});
		expect(
			organizationRunnerPolicySchema.parse(policy).providers?.test?.apiKey
				?.accountId,
		).toBe("abc");
	});

	it("still allows Bedrock to omit its account ID or supply 12 digits", () => {
		const key = {
			vendor: "aws-bedrock" as const,
			region: "us-east-1",
			secretRef: "BEDROCK_KEY",
		};
		for (const accountId of [undefined, "123456789012"]) {
			const { save, test } = validateKey({ ...key, accountId });
			expect(test.success).toBe(true);
			expect(save.success).toBe(true);
		}
		const { save, test } = validateKey({ ...key, accountId: "abc" });
		expect(test.error?.issues).toMatchObject([
			{ path: ["apiKey", "accountId"] },
		]);
		expect(save.error?.issues).toMatchObject([
			{ path: ["policy", "providers", "test", "apiKey", "accountId"] },
		]);
	});
});

describe("setRunnerPolicyInputSchema size limits", () => {
	const provider = (modelCount: number) => ({
		name: "Local",
		kind: "local" as const,
		enabled: true,
		billing: "Own machine",
		efforts: [],
		models: Object.fromEntries(
			Array.from({ length: modelCount }, (_, i) => [`m${i}`, {}]),
		),
	});
	const input = (providers: Record<string, ReturnType<typeof provider>>) =>
		setRunnerPolicyInputSchema.safeParse({
			expectedRevision: 0,
			policy: { ...platformRunnerPolicy, providers },
		});
	const providersOf = (count: number) =>
		Object.fromEntries(
			Array.from({ length: count }, (_, i) => [`p${i}`, provider(1)]),
		);

	it("accepts the maximum and rejects one more provider", () => {
		expect(input(providersOf(RUNNER_POLICY_MAX_PROVIDERS)).success).toBe(true);
		const result = input(providersOf(RUNNER_POLICY_MAX_PROVIDERS + 1));
		expect(result.success).toBe(false);
	});

	it("accepts the maximum and rejects one more model in a provider", () => {
		expect(
			input({ a: provider(RUNNER_POLICY_MAX_MODELS_PER_PROVIDER) }).success,
		).toBe(true);
		const result = input({
			a: provider(RUNNER_POLICY_MAX_MODELS_PER_PROVIDER + 1),
		});
		expect(result.success).toBe(false);
	});
});
