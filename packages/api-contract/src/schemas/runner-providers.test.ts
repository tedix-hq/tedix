import { describe, expect, it } from "vite-plus/test";
import {
	RUNNER_POLICY_MAX_MODELS_PER_PROVIDER,
	RUNNER_POLICY_MAX_PROVIDERS,
	RunnerProviderApiKeySchema,
	RunnerProviderGatewaySchema,
	awsRegionError,
	azureEndpointError,
} from "./runner-providers";
import {
	platformRunnerPolicy,
	setRunnerPolicyInputSchema,
} from "./runner-policy";

const gateway = (baseUrl: string) =>
	RunnerProviderGatewaySchema.safeParse({
		type: "openai-compatible",
		baseUrl,
		keySecretRef: "GATEWAY_KEY",
	});

describe("RunnerProviderGatewaySchema", () => {
	it("keeps keys out of the stored gateway address", () => {
		expect(gateway("https://gateway.example.com/v1").success).toBe(true);
		for (const baseUrl of [
			"https://user@gateway.example.com/v1",
			"https://user:secret@gateway.example.com/v1",
			"https://gateway.example.com/v1?api_key=secret",
			"https://gateway.example.com/v1#secret",
		]) {
			const result = gateway(baseUrl);
			expect(result.success, baseUrl).toBe(false);
			expect(result.error?.issues[0]?.message).toBe(
				"Use an HTTPS address without credentials, query parameters or a fragment",
			);
		}
	});

	it("refuses addresses that calls would refuse", () => {
		for (const [baseUrl, message] of [
			["https://10.0.0.1/v1", "IP literal hosts are not allowed"],
			["https://foo.internal/v1", "Local-style hostnames are not allowed"],
			["https://localhost/v1", "Localhost is not allowed"],
			[
				"https://api.tedix.dev/v1",
				"Tedix platform hosts cannot be model routes",
			],
		] as const) {
			const result = gateway(baseUrl);
			expect(result.success, baseUrl).toBe(false);
			expect(result.error?.issues[0]?.message, baseUrl).toBe(message);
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
		expect(awsRegionError("US-East-1")).toMatch(/lowercase/);
	});

	it("accepts only Azure OpenAI resource addresses", () => {
		expect(azureEndpointError("https://x.openai.azure.com")).toBeNull();
		expect(azureEndpointError("https://x.openai.azure.com/")).toBeNull();
		for (const bad of [
			"https://foo.openai.azure.com/openai",
			"https://foo.openai.azure.com/openai/v1",
			"https://foo.openai.azure.com/?api-version=1",
			"https://foo.openai.azure.com#frag",
			"https://x.example.com",
			"https://x.openai.azure.com.evil.test",
			"http://x.openai.azure.com",
			"https://x.openai.azure.com:444",
			"x.openai.azure.com",
		])
			expect(azureEndpointError(bad), bad).toMatch(/openai\.azure\.com/);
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
		expect(result.error?.issues[0]?.message).toBe(
			`At most ${RUNNER_POLICY_MAX_PROVIDERS} providers`,
		);
	});

	it("accepts the maximum and rejects one more model in a provider", () => {
		expect(
			input({ a: provider(RUNNER_POLICY_MAX_MODELS_PER_PROVIDER) }).success,
		).toBe(true);
		const result = input({
			a: provider(RUNNER_POLICY_MAX_MODELS_PER_PROVIDER + 1),
		});
		expect(result.success).toBe(false);
		expect(result.error?.issues[0]?.message).toBe(
			`At most ${RUNNER_POLICY_MAX_MODELS_PER_PROVIDER} models per provider`,
		);
	});
});
