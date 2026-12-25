import { expect, it, vi } from "vite-plus/test";
import {
	applyGatewayKey,
	customerGatewayModel,
	tapGatewayUsage,
} from "./customer-gateway";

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
