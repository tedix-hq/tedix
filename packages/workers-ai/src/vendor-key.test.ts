import { generateText } from "ai";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { vendorKeyGatewayModel, vendorKeyGatewayRoute } from "./vendor-key";

const env = {
	AI_GATEWAY_ACCOUNT_ID: "acct",
	AI_GATEWAY_LLM_ID: "llm",
	CF_AI_GATEWAY_TOKEN: "gateway-token",
};

afterEach(() => vi.restoreAllMocks());

it("never sends a call admission gave no organization key", async () => {
	const sent = vi.spyOn(globalThis, "fetch");
	const route = vendorKeyGatewayRoute(env, "anthropic", "claude-sonnet-4-5")!;
	await expect(
		generateText({
			model: vendorKeyGatewayModel(route, async () => ({
				metadata: "{}",
				hasKey: false,
				applyProviderCredential: () => {},
			})),
			prompt: "Say OK",
			maxRetries: 0,
		}),
	).rejects.toThrow("organization's own key");
	expect(sent).not.toHaveBeenCalled();
});
