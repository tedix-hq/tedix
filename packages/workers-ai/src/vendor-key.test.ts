import { generateText } from "ai";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { applyProviderApiKey } from "./gateway-transport";
import { vendorKeyModel, vendorKeyRoute } from "./vendor-key";

const env = {
	AI_GATEWAY_ACCOUNT_ID: "acct",
	AI_GATEWAY_LLM_ID: "llm",
	CF_AI_GATEWAY_TOKEN: "gateway-token",
};

afterEach(() => vi.restoreAllMocks());

it("never sends a call admission gave no organization key", async () => {
	const sent = vi.spyOn(globalThis, "fetch");
	const route = vendorKeyRoute(env, "anthropic", "claude-sonnet-4-5")!;
	await expect(
		generateText({
			model: vendorKeyModel(route, async () => ({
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

it.each([
	{
		provider: "anthropic",
		url: "https://api.anthropic.com/v1/messages",
		authHeader: "x-api-key",
		auth: "tenant-key",
		reply: {
			id: "msg-test",
			type: "message",
			role: "assistant",
			model: "test-model",
			content: [{ type: "text", text: "ok" }],
			stop_reason: "end_turn",
			usage: {
				input_tokens: 4,
				output_tokens: 2,
				cache_creation_input_tokens: 1,
				cache_read_input_tokens: 3,
			},
		},
		tokens: [8, 2, 3, 1],
	},
	{
		provider: "openai",
		url: "https://api.openai.com/v1/responses",
		authHeader: "authorization",
		auth: "Bearer tenant-key",
		reply: {
			id: "resp-test",
			object: "response",
			created_at: 1,
			model: "test-model",
			status: "completed",
			output: [
				{
					type: "message",
					id: "msg-test",
					role: "assistant",
					content: [{ type: "output_text", text: "ok", annotations: [] }],
				},
			],
			usage: {
				input_tokens: 8,
				output_tokens: 2,
				input_tokens_details: { cached_tokens: 3 },
			},
		},
		tokens: [8, 2, 3, 0],
	},
	{
		provider: "google",
		url: "https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent",
		authHeader: "x-goog-api-key",
		auth: "tenant-key",
		reply: {
			candidates: [
				{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" },
			],
			usageMetadata: {
				promptTokenCount: 8,
				candidatesTokenCount: 2,
				cachedContentTokenCount: 3,
				thoughtsTokenCount: 1,
			},
		},
		tokens: [8, 3, 3, 0],
	},
] as const)(
	"sends native $provider requests and records direct usage",
	async (row) => {
		const route = vendorKeyRoute({}, row.provider, "test-model")!;
		const record = vi.fn();
		const beforeDispatch = vi.fn();
		const sent = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (request) => {
				expect(beforeDispatch).toHaveBeenCalledOnce();
				expect(request).toBeInstanceOf(Request);
				const outbound = request as Request;
				expect(outbound.url).toBe(row.url);
				expect(outbound.redirect).toBe("manual");
				expect(outbound.headers.get(row.authHeader)).toBe(row.auth);
				expect(
					[...outbound.headers.keys()].some((name) =>
						name.startsWith("cf-aig-"),
					),
				).toBe(false);
				return Response.json(row.reply);
			});
		const authorize = vi.fn(async () => ({
			metadata: "{}",
			hasKey: true,
			applyProviderCredential: (headers: Headers) =>
				applyProviderApiKey(headers, {
					provider: route.vendor,
					apiKey: "tenant-key",
					ownKey: true,
				}),
			beforeDispatch,
			recordDirectUsage: record,
		}));
		const result = await generateText({
			model: vendorKeyModel(route, authorize),
			prompt: "Say OK",
			maxRetries: 0,
		});
		expect(result.text).toBe("ok");
		expect(sent).toHaveBeenCalledOnce();
		expect(authorize).toHaveBeenCalledWith(
			expect.objectContaining({
				execution: expect.objectContaining({
					transportKind: "direct-https",
					providerOrigin: new URL(row.url).origin,
					gatewayAccountId: null,
					gatewayId: null,
				}),
			}),
		);
		const [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens] =
			row.tokens;
		expect(record).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				success: true,
				usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens },
			}),
		);
	},
);
