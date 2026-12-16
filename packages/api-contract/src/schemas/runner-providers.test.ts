import { describe, expect, it } from "vite-plus/test";
import {
	RUNNER_POLICY_MAX_MODELS_PER_PROVIDER,
	RUNNER_POLICY_MAX_PROVIDERS,
	RunnerProviderGatewaySchema,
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
