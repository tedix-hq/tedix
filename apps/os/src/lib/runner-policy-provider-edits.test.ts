import {
	type OrganizationRunnerPolicy,
	platformRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { expect, it } from "vite-plus/test";
import { setGatewayProvider } from "./runner-policy-provider-edits";

it("keeps coding-work approval and other settings when a gateway's key is replaced", () => {
	const gateway = {
		type: "openai-compatible" as const,
		baseUrl: "https://gateway.example.com/v1",
		keySecretRef: "GATEWAY_KEY_OLD",
	};
	const policy = {
		...platformRunnerPolicy,
		providers: {
			gw: {
				name: "Gateway",
				kind: "gateway",
				enabled: true,
				billing: "Your own gateway: it bills you, Tedix adds no fee",
				monthlySpendLimitUsd: 50,
				useForCodingWork: true,
				priceList: { provider: "openai", fallback: ["azure-openai"] },
				chatProviders: ["openai"],
				vendor: "openai",
				families: { opus: "Hard problems" },
				gateway,
				efforts: [],
				models: { "gpt-6": {} },
			},
		},
	} as unknown as OrganizationRunnerPolicy;

	const next = setGatewayProvider(policy, {
		id: "gw",
		name: "Gateway",
		gateway: { ...gateway, keySecretRef: "GATEWAY_KEY_NEW" },
		enabled: true,
		models: [],
	});

	expect(next.providers?.gw).toEqual({
		...policy.providers?.gw,
		gateway: { ...gateway, keySecretRef: "GATEWAY_KEY_NEW" },
	});
});
