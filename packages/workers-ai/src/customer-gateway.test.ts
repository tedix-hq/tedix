import { expect, it } from "vite-plus/test";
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
