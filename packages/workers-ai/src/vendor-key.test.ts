import { generateText } from "ai";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { applyProviderApiKey } from "./gateway-transport";
import { vendorKeyGatewayModel, vendorKeyGatewayRoute } from "./vendor-key";

const env = {
	AI_GATEWAY_ACCOUNT_ID: "acct",
	AI_GATEWAY_LLM_ID: "llm",
	CF_AI_GATEWAY_TOKEN: "gateway-token",
};

const replies = {
	anthropic: {
		id: "msg_1",
		type: "message",
		role: "assistant",
		model: "claude-sonnet-4-5",
		content: [{ type: "text", text: "OK" }],
		stop_reason: "end_turn",
		usage: { input_tokens: 5, output_tokens: 1 },
	},
	openai: {
		id: "resp_1",
		object: "response",
		created_at: 1,
		status: "completed",
		model: "gpt-5-mini",
		output: [
			{
				type: "message",
				id: "m1",
				status: "completed",
				role: "assistant",
				content: [{ type: "output_text", text: "OK", annotations: [] }],
			},
		],
		usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
	},
};

afterEach(() => vi.restoreAllMocks());

describe("vendorKeyGatewayModel", () => {
	for (const [provider, model, url, header, value] of [
		[
			"anthropic",
			"claude-sonnet-4-5",
			"https://gateway.ai.cloudflare.com/v1/acct/llm/anthropic/v1/messages",
			"x-api-key",
			"sk-ant-org",
		],
		[
			"openai",
			"gpt-5-mini",
			"https://gateway.ai.cloudflare.com/v1/acct/llm/openai/responses",
			"authorization",
			"Bearer sk-org",
		],
	] as const)
		it(`sends a ${provider} call through the gateway on the organization's key`, async () => {
			const sent = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(Response.json(replies[provider]));
			const route = vendorKeyGatewayRoute(env, provider, model)!;
			const result = await generateText({
				model: vendorKeyGatewayModel(route, async ({ execution }) => {
					expect(execution).toMatchObject({ provider, requestModel: model });
					return {
						metadata: '{"orgId":"org-1"}',
						hasKey: true,
						applyProviderCredential: (headers) =>
							applyProviderApiKey(headers, {
								provider,
								apiKey: value.replace("Bearer ", ""),
								ownKey: true,
							}),
					};
				}),
				prompt: "Say OK",
			});
			expect(result.text).toBe("OK");
			const [target, init] = sent.mock.calls[0]!;
			expect(String(target)).toBe(url);
			const headers = new Headers(init?.headers);
			expect(headers.get(header)).toBe(value);
			expect(headers.get("cf-aig-authorization")).toBe("Bearer gateway-token");
			expect(headers.get("cf-aig-metadata")).toBe('{"orgId":"org-1"}');
			expect(headers.get("cf-aig-collect-log")).toBe("true");
		});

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
});
