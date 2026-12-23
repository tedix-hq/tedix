import { expect, it } from "vite-plus/test";
import {
	ProviderExecutionIdentitySchema,
	providerDeploymentScope,
	workersAiKeyExecutionIdentity,
} from "./provider-execution";

it("binds a Workers AI key call to the organization's account", () => {
	const account = "orgacct123";
	const model = "@cf/openai/gpt-oss-120b";
	const identity = workersAiKeyExecutionIdentity({ account, model });
	const other = workersAiKeyExecutionIdentity({ account: "orgacct456", model });
	expect(providerDeploymentScope(identity)).not.toBe(
		providerDeploymentScope(other),
	);
	expect(() =>
		ProviderExecutionIdentitySchema.parse({
			...identity,
			providerOrigin: "https://evil.test",
		}),
	).toThrow();
	expect(() =>
		workersAiKeyExecutionIdentity({ account, model: "cloudflare/auto" }),
	).toThrow();
});
