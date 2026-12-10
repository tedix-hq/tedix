import { expect, it } from "vite-plus/test";
import {
	ProviderExecutionIdentitySchema,
	providerDeploymentScope,
	workersAiKeyExecutionIdentity,
} from "./provider-execution";

it("binds a Workers AI key call to the organization's account", () => {
	const identity = workersAiKeyExecutionIdentity({
		account: "orgacct123",
		model: "@cf/openai/gpt-oss-120b",
	});
	expect(providerDeploymentScope(identity)).toBe(
		JSON.stringify(["workers-ai-key", "orgacct123"]),
	);
	expect(() =>
		ProviderExecutionIdentitySchema.parse({
			...identity,
			providerOrigin: "https://evil.test",
		}),
	).toThrow();
	expect(() =>
		workersAiKeyExecutionIdentity({
			account: "orgacct123",
			model: "cloudflare/auto",
		}),
	).toThrow();
});
