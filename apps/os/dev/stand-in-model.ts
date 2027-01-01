#!/usr/bin/env bun
/**
 * A stand-in for a local model server, so chat can be walked without one: two
 * OpenAI-compatible models that answer differently and slowly enough to stop.
 *
 *   bun run --cwd apps/os dev:model-stand-in
 *   TEDIX_LOCAL_MODEL_BASE_URL=http://127.0.0.1:8794/v1 \
 *     TEDIX_LOCAL_MODEL_IDS=stand-in-careful,stand-in-quick \
 *     bun run-local --inference=local
 */

const PORT = Number(process.env.STAND_IN_MODEL_PORT ?? 8794);
/** Milliseconds between streamed words. */
const GAP_MS = Number(process.env.STAND_IN_MODEL_GAP_MS ?? 120);

const ANSWERS: Record<string, string> = {
	"stand-in-careful":
		"Here is the careful answer. Start with the oldest overdue item, confirm who owns it, and agree a new date before you send anything. Then check the next two deadlines so nothing else slips while you wait.",
	"stand-in-quick":
		"Quick answer: chase the overdue item today and ask its owner for a date.",
};

type ChatRequest = {
	model?: string;
	stream?: boolean;
	messages?: { role: string; content: unknown }[];
};

const chunk = (model: string, delta: object, finish: string | null = null) =>
	`data: ${JSON.stringify({
		id: "stand-in",
		object: "chat.completion.chunk",
		created: 0,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	})}\n\n`;

Bun.serve({
	port: PORT,
	hostname: "127.0.0.1",
	async fetch(
		request: Parameters<NonNullable<Serve.Options<undefined>["fetch"]>>[0],
	) {
		const { pathname } = new URL(request.url);
		if (pathname === "/v1/models")
			return Response.json({
				object: "list",
				data: Object.keys(ANSWERS).map((id) => ({ id, object: "model" })),
			});
		if (pathname !== "/v1/chat/completions")
			return new Response("Not found\n", { status: 404 });
		const body = (await request.json()) as ChatRequest;
		const model = body.model ?? "stand-in-careful";
		const answer = ANSWERS[model] ?? ANSWERS["stand-in-careful"]!;
		const usage = {
			prompt_tokens: 100,
			completion_tokens: 40,
			total_tokens: 140,
		};
		if (!body.stream)
			return Response.json({
				id: "stand-in",
				object: "chat.completion",
				created: 0,
				model,
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: answer },
						finish_reason: "stop",
					},
				],
				usage,
			});
		const encoder = new TextEncoder();
		let cancelled = false;
		return new Response(
			new ReadableStream({
				async start(controller) {
					const send = (text: string) =>
						controller.enqueue(encoder.encode(text));
					for (const word of answer.match(/\S+\s*/g) ?? []) {
						await Bun.sleep(GAP_MS);
						if (cancelled) return;
						send(chunk(model, { content: word }));
					}
					send(chunk(model, {}, "stop"));
					send("data: [DONE]\n\n");
					controller.close();
				},
				cancel() {
					cancelled = true;
				},
			}),
			{ headers: { "Content-Type": "text/event-stream" } },
		);
	},
});

console.log(`stand-in model server on http://127.0.0.1:${PORT}/v1`);
