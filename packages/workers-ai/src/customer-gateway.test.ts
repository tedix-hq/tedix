import { streamText } from "ai";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	customerGatewayModel,
	type GatewayCallUsage,
} from "./customer-gateway";

const sse = (events: unknown[]) =>
	new Response(
		events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
			"data: [DONE]\n\n",
		{ headers: { "content-type": "text/event-stream" } },
	);

describe("customerGatewayModel", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("sends the organization's key straight to its gateway and records the streamed usage", async () => {
		const sent: Request[] = [];
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			sent.push(new Request(url, init));
			return sse([
				{
					id: "1",
					object: "chat.completion.chunk",
					created: 1,
					model: "openai/gpt-5-mini",
					choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }],
				},
				{
					id: "1",
					object: "chat.completion.chunk",
					created: 1,
					model: "openai/gpt-5-mini",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: { prompt_tokens: 12, completion_tokens: 1 },
				},
			]);
		});
		const recorded: Array<[GatewayCallUsage | null, boolean]> = [];
		const model = customerGatewayModel({
			baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/team/compat/",
			model: "openai/gpt-5-mini",
			authorize: async () => ({
				apiKey: "cf-token-0123",
				record: (usage, success) => recorded.push([usage, success]),
			}),
		});
		const result = streamText({ model, prompt: "Say ok" });
		expect(await result.text).toBe("ok");
		const [request] = sent;
		expect(request!.url).toBe(
			"https://gateway.ai.cloudflare.com/v1/acct/team/compat/chat/completions",
		);
		expect(request!.headers.get("authorization")).toBe("Bearer cf-token-0123");
		expect(request!.headers.get("cf-aig-authorization")).toBe(
			"Bearer cf-token-0123",
		);
		expect(request!.headers.get("cf-aig-metadata")).toBeNull();
		expect(recorded).toEqual([
			[
				{
					inputTokens: 12,
					outputTokens: 1,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
				},
				true,
			],
		]);
	});

	it("refuses a private gateway address", () => {
		expect(() =>
			customerGatewayModel({
				baseUrl: "https://10.0.0.5/v1",
				model: "m",
				authorize: async () => ({ apiKey: "k", record: () => {} }),
			}),
		).toThrow();
	});
});
