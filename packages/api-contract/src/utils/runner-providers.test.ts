import { describe, expect, it } from "vite-plus/test";
import {
	organizationRunnerPolicySchema,
	platformRunnerPolicy,
} from "../schemas/runner-policy";
import { priceListAccount, priceListCandidates } from "./runner-providers";

const providers = platformRunnerPolicy.providers!;

describe("runner providers in the policy", () => {
	it("accepts the platform seed and rejects raw keys and long good-at lines", () => {
		expect(
			organizationRunnerPolicySchema.safeParse(platformRunnerPolicy).success,
		).toBe(true);
		const withKey = (apiKeyRef: string, goodAt = "ok") => ({
			...platformRunnerPolicy,
			providers: {
				x: {
					name: "X",
					enabled: true,
					billing: "b",
					efforts: [],
					models: { m: { goodAt } },
					apiKeyRef,
				},
			},
		});
		expect(
			organizationRunnerPolicySchema.safeParse(withKey("op://vault/item/key"))
				.success,
		).toBe(true);
		expect(
			organizationRunnerPolicySchema.safeParse(withKey("sk-live-123")).success,
		).toBe(false);
		expect(
			organizationRunnerPolicySchema.safeParse(
				withKey("op://vault/item/key", "x".repeat(161)),
			).success,
		).toBe(false);
	});

	it("prices from the provider's price list", () => {
		expect(priceListCandidates(providers, "codex")).toEqual([
			"codex",
			"openai",
			"azure-openai",
		]);
		expect(priceListCandidates(providers, "amazon-bedrock")).toEqual([
			"amazon-bedrock",
			"aws-bedrock",
		]);
		expect(
			priceListCandidates(providers, "opencode", "opencode/azure/gpt-6.2-sol"),
		).toEqual(["opencode", "azure-openai", "openai"]);
		const edited = structuredClone(providers);
		edited["opencode/amazon-bedrock"]!.priceList = {
			provider: "aws-bedrock",
			account: "111111111111",
		};
		expect(priceListAccount(edited, "aws-bedrock")).toBe("111111111111");
	});
});
