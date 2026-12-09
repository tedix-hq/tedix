import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { describe, expect, it } from "vite-plus/test";
import {
	addCustomModel,
	addProvider,
	diffRunnerPolicies,
	setModelGoodAt,
	setModelHidden,
	setProviderEnabled,
} from "./runner-policy";

describe("model settings edits", () => {
	it("saves hidden models, good-at lines, custom models and new providers into the policy", () => {
		let policy = setModelHidden(
			platformRunnerPolicy,
			"opencode/amazon-bedrock",
			"us.anthropic.claude-opus-5-5",
			true,
		);
		policy = setModelGoodAt(policy, "codex", "gpt-6.2-sol", "  bounded fixes ");
		policy = addCustomModel(policy, "codex", "gpt-7");
		policy = setProviderEnabled(policy, "antigravity", false);
		const added = addProvider(policy, {
			templateKey: "opencode-azure",
			name: "Team Azure",
			apiKeyRef: "op://vault/azure/key",
		});
		policy = added.policy;

		expect(added.id).toBe("opencode/azure-team-azure");
		const providers = policy.providers!;
		expect(
			providers["opencode/amazon-bedrock"]!.models[
				"us.anthropic.claude-opus-5-5"
			],
		).toEqual({ hidden: true });
		expect(providers.codex!.models["gpt-6.2-sol"]).toEqual({
			goodAt: "bounded fixes",
		});
		expect(providers.codex!.models["gpt-7"]).toEqual({});
		expect(providers.antigravity!.enabled).toBe(false);
		expect(providers[added.id]!.apiKeyRef).toBe("op://vault/azure/key");
		expect(() =>
			addProvider(policy, {
				templateKey: "codex",
				name: "Bad",
				apiKeyRef: "sk-raw-key",
			}),
		).toThrow();
		expect(
			diffRunnerPolicies(platformRunnerPolicy, policy).filter((line) =>
				/hid|good at|Added provider|turned off/.test(line),
			),
		).toEqual(
			expect.arrayContaining([
				"OpenCode on Amazon Bedrock: hid us.anthropic.claude-opus-5-5",
				"Codex: changed what gpt-6.2-sol is good at",
				"Antigravity: turned off",
				"Added provider Team Azure",
			]),
		);
	});
});
