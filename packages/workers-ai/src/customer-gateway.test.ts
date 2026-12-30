import { expect, it, vi } from "vite-plus/test";
import {
	applyGatewayKey,
	customerGatewayModel,
	tapGatewayUsage,
} from "./customer-gateway";
import { reportEndedCallUsage } from "./ended-call-usage";

it("refuses a private gateway address", () => {
	expect(() =>
		customerGatewayModel({
			baseUrl: "https://10.0.0.5/v1",
			model: "m",
			authorize: async () => ({ apiKey: "k", record: () => {} }),
		}),
	).toThrow();
});

it("sends completions to the gateway URL without its trailing slashes", async () => {
	const send = vi.fn(async () =>
		Response.json({ error: { message: "Gateway refused" } }, { status: 401 }),
	);
	vi.stubGlobal("fetch", send);
	try {
		const model = customerGatewayModel({
			baseUrl: "https://models.example/team//v1///",
			model: "fixture-model",
			authorize: async () => ({ apiKey: "fixture-key", record: () => {} }),
		});
		await expect(
			model.doGenerate({
				prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
			}),
		).rejects.toMatchObject({ statusCode: 401 });
		expect(send).toHaveBeenCalledExactlyOnceWith(
			"https://models.example/team//v1/chat/completions",
			expect.objectContaining({ method: "POST" }),
		);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("authenticates to Cloudflare without overriding the stored upstream key", () => {
	const headers = new Headers({ Authorization: "Bearer sdk-placeholder" });
	applyGatewayKey(
		headers,
		"https://gateway.ai.cloudflare.com/v1/account/team/compat/chat/completions",
		"gateway-token",
		{ Authorization: "Bearer extra" },
	);
	expect(headers.get("cf-aig-authorization")).toBe("Bearer gateway-token");
	expect(headers.has("authorization")).toBe(false);
});

it("adds the gateway's extra headers but never lets them replace the key", () => {
	const headers = new Headers();
	applyGatewayKey(
		headers,
		"https://openrouter.ai/api/v1/chat/completions",
		"sk-or-key",
		{
			"X-Title": "Tedix",
			Authorization: "Bearer other",
			"cf-aig-authorization": "Bearer other",
		},
	);
	expect(headers.get("x-title")).toBe("Tedix");
	expect(headers.get("authorization")).toBe("Bearer sk-or-key");
	expect(headers.get("cf-aig-authorization")).toBeNull();
});

const usageEvent = `data: ${JSON.stringify({
	usage: { prompt_tokens: 7, completion_tokens: 3 },
})}\n\n`;

function eventStream(source: ReadableStream<Uint8Array>): Response {
	return new Response(source, {
		headers: { "content-type": "text/event-stream" },
	});
}

it("reports usage once when the client cancels a streamed reply", async () => {
	const encoder = new TextEncoder();
	const calls: unknown[] = [];
	const response = tapGatewayUsage(
		eventStream(
			new ReadableStream({
				start(controller) {
					controller.enqueue(encoder.encode(usageEvent));
				},
			}),
		),
		(usage) => calls.push(usage),
	);
	const reader = response.body!.getReader();
	await reader.read();
	await reader.cancel();
	expect(calls).toHaveLength(1);
	expect(calls[0]).toMatchObject({ inputTokens: 7, outputTokens: 3 });
});

it("reports usage once when the source of a streamed reply errors", async () => {
	const encoder = new TextEncoder();
	const calls: unknown[] = [];
	let sent = false;
	const response = tapGatewayUsage(
		eventStream(
			new ReadableStream({
				pull(controller) {
					if (sent) return controller.error(new Error("upstream reset"));
					sent = true;
					controller.enqueue(encoder.encode(usageEvent));
				},
			}),
		),
		(usage) => calls.push(usage),
	);
	const reader = response.body!.getReader();
	await reader.read();
	await expect(reader.read()).rejects.toThrow("upstream reset");
	expect(calls).toHaveLength(1);
	expect(calls[0]).toMatchObject({ inputTokens: 7, outputTokens: 3 });
});

it("returns Gemini's tool call signature, or Google's placeholder without one", async () => {
	const send = vi.fn(async (_url: string, _init: { body: string }) =>
		Response.json({
			choices: [
				{
					index: 0,
					finish_reason: "tool_calls",
					message: {
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: "call-1",
								type: "function",
								function: { name: "lookup", arguments: "{}" },
								extra_content: { google: { thought_signature: "signed" } },
							},
						],
					},
				},
			],
			usage: { prompt_tokens: 7, completion_tokens: 3 },
		}),
	);
	vi.stubGlobal("fetch", send);
	try {
		const model = customerGatewayModel({
			baseUrl: "https://models.example/v1",
			model: "gemini-3.1-flash-lite",
			authorize: async () => ({ apiKey: "fixture-key", record: () => {} }),
		});
		const user = {
			role: "user" as const,
			content: [{ type: "text" as const, text: "Look it up" }],
		};
		const { content } = await model.doGenerate({ prompt: [user] });
		const call = content.find((part) => part.type === "tool-call")!;
		const replay = (providerOptions: typeof call.providerMetadata) =>
			model.doGenerate({
				prompt: [
					user,
					{
						role: "assistant",
						content: [
							{
								type: "tool-call",
								toolCallId: call.toolCallId,
								toolName: call.toolName,
								input: {},
								providerOptions,
							},
						],
					},
					{
						role: "tool",
						content: [
							{
								type: "tool-result",
								toolCallId: call.toolCallId,
								toolName: call.toolName,
								output: { type: "text", value: "42" },
							},
						],
					},
				],
			});
		await replay(call.providerMetadata);
		await replay(undefined);
		const sent = send.mock.calls
			.slice(1)
			.map(
				([, init]) =>
					JSON.parse(init.body).messages[1].tool_calls[0].extra_content.google
						.thought_signature,
			);
		expect(sent).toEqual(["signed", "skip_thought_signature_validator"]);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("reports a paid call's use only once it has ended", async () => {
	const chunk = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
	// Some models repeat a running count on every chunk.
	const partial = chunk({
		choices: [{ delta: { content: "Hi" }, finish_reason: null }],
		usage: { prompt_tokens: 7, completion_tokens: 1 },
	});
	const final = chunk({
		type: "response.completed",
		response: { usage: { input_tokens: 7, output_tokens: 3 } },
	});
	const report = vi.fn(async () => {});
	const call = { organizationId: "org-1", executionId: "execution-1" };
	const open = (text: string, status = 200) =>
		reportEndedCallUsage(
			new Response(
				new ReadableStream({
					start: (controller) =>
						controller.enqueue(new TextEncoder().encode(text)),
				}),
				{ status, headers: { "content-type": "text/event-stream" } },
			),
			call,
			report,
		).body!.getReader();

	// Broken off, or refused: the provider's log decides, not this reply.
	for (const reader of [open(partial), open(final, 400)]) {
		await reader.read();
		await reader.cancel();
	}
	expect(report).not.toHaveBeenCalled();

	// Clients stop reading at the final event without waiting for the end.
	const reader = open(partial + final);
	await reader.read();
	await reader.cancel();
	expect(report).toHaveBeenCalledExactlyOnceWith({
		...call,
		inputTokens: 7,
		outputTokens: 3,
		cachedInputTokens: 0,
	});
});

it("reports Azure OpenAI cache writes so the hold keeps their premium", async () => {
	const report = vi.fn(async () => {});
	const call = { organizationId: "org-1", executionId: "execution-1" };
	const completed = {
		type: "response.completed",
		response: {
			usage: {
				input_tokens: 12_399,
				input_tokens_details: { cache_write_tokens: 12_396, cached_tokens: 0 },
				output_tokens: 6,
			},
		},
	};
	await reportEndedCallUsage(
		new Response(`data: ${JSON.stringify(completed)}\n\n`, {
			headers: { "content-type": "text/event-stream" },
		}),
		call,
		report,
	).text();
	expect(report).toHaveBeenCalledExactlyOnceWith({
		...call,
		inputTokens: 12_399,
		outputTokens: 6,
		cachedInputTokens: 0,
		cacheWriteTokens: 12_396,
	});
});
