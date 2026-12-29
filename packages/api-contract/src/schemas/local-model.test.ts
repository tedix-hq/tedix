import { afterEach, expect, it, vi } from "vite-plus/test";
import { localModelAbilities, localModelFetch } from "./local-model";

const baseUrl = "http://localhost:1234/v1";
const completionUrl = `${baseUrl}/chat/completions`;

afterEach(() => {
	vi.restoreAllMocks();
});

it("rejects with a timeout error even when the local fetch never settles", async () => {
	const deadline = new AbortController();
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(() => new Promise(() => {}));
	const result = localModelFetch(baseUrl)(completionUrl, { method: "POST" });
	const reason = new DOMException("Timed out", "TimeoutError");
	const rejection = expect(result).rejects.toMatchObject({ cause: reason });

	await Promise.resolve();
	deadline.abort(reason);

	await rejection;
	expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

it("preserves the caller's cancellation reason for a pending fetch", async () => {
	const controller = new AbortController();
	vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));
	const result = localModelFetch(baseUrl)(completionUrl, {
		method: "POST",
		signal: controller.signal,
	});
	const reason = new Error("Caller canceled");
	const rejection = expect(result).rejects.toBe(reason);

	await Promise.resolve();
	controller.abort(reason);
	await rejection;
});

it("asks Ollama for room for the whole request and returns its tool call", async () => {
	const sent: Array<{ url: string; body: any }> = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		if (request.url.endsWith("/api/version"))
			return Response.json({ version: "0.40.26" });
		sent.push({ url: request.url, body: await request.json() });
		const lines = [
			{ model: "small", message: { content: "Let me " } },
			{
				model: "small",
				message: {
					content: "",
					tool_calls: [
						{ function: { name: "run_code", arguments: { code: "1" } } },
					],
				},
			},
			{ model: "small", done: true, prompt_eval_count: 9, eval_count: 2 },
		].map((line) => JSON.stringify(line));
		// A line may arrive in two pieces.
		const text = `${lines.join("\n")}\n`;
		return new Response(
			new ReadableStream({
				start(controller) {
					const bytes = new TextEncoder().encode(text);
					controller.enqueue(bytes.slice(0, 60));
					controller.enqueue(bytes.slice(60));
					controller.close();
				},
			}),
		);
	});
	const ollama = "http://localhost:11434/v1";
	const response = await localModelFetch(ollama)(`${ollama}/chat/completions`, {
		method: "POST",
		body: JSON.stringify({
			model: "small",
			stream: true,
			messages: [
				{ role: "system", content: "x".repeat(100_000) },
				{
					role: "assistant",
					tool_calls: [
						{
							id: "a",
							function: { name: "run_code", arguments: '{"code":"0"}' },
						},
					],
				},
				{ role: "tool", tool_call_id: "a", content: "done" },
			],
		}),
	});
	const events = (await response.text()).split("\n\n").filter(Boolean);

	expect(sent[0]?.url).toBe("http://localhost:11434/api/chat");
	expect(sent[0]?.body).toMatchObject({
		truncate: false,
		options: { num_ctx: 32_768 },
	});
	expect(sent[0]?.body.messages.slice(1)).toEqual([
		{
			role: "assistant",
			content: "",
			tool_calls: [
				{ function: { name: "run_code", arguments: { code: "0" } } },
			],
		},
		{ role: "tool", content: "done", tool_name: "run_code" },
	]);
	expect(JSON.parse(events[1]!.slice(6)).choices[0].delta.tool_calls).toEqual([
		expect.objectContaining({
			index: 0,
			function: { name: "run_code", arguments: '{"code":"1"}' },
		}),
	]);
	expect(JSON.parse(events[2]!.slice(6))).toMatchObject({
		choices: [{ finish_reason: "tool_calls" }],
		usage: { prompt_tokens: 9, completion_tokens: 2 },
	});
	expect(events[3]).toBe("data: [DONE]");
});

it("knows which models cannot call tools, and which see pictures", async () => {
	const answers: Record<string, unknown> = {
		"http://localhost:7001/api/version": { version: "0.40.26" },
		"http://localhost:7001/api/show": { capabilities: ["completion"] },
		"http://localhost:7002/api/v0/models/looks": {
			type: "vlm",
			capabilities: ["tool_use"],
		},
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const answer = answers[String(input)];
		return Response.json(answer ?? {}, { status: answer ? 200 : 404 });
	});
	expect(
		await localModelAbilities("http://localhost:7001/v1", "talks"),
	).toEqual({ pictures: false, tools: false });
	expect(
		await localModelAbilities("http://localhost:7002/v1", "looks"),
	).toEqual({ pictures: true, tools: true });
});
