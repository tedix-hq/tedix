import { expect, test } from "bun:test";
import { listLocalModels, streamLocalModelReply } from "./local-model-client";

test("discovers Ollama models on loopback and excludes cloud entries", async () => {
	const ids = await listLocalModels(
		{ provider: "ollama", port: 11438 },
		async (url, init) => {
			expect(url).toBe("http://127.0.0.1:11438/api/tags");
			expect(init?.redirect).toBe("error");
			return Response.json({
				models: [
					{ name: "smollm2:135m" },
					{ name: "gpt-oss:120b-cloud" },
					{ name: "remote-alias", remote_host: "https://ollama.com" },
				],
			});
		},
	);
	expect(ids).toEqual(["smollm2:135m"]);
});

test("discovers LM Studio models through the OpenAI-compatible endpoint", async () => {
	const ids = await listLocalModels(
		{ provider: "lmstudio", port: 1234 },
		async (url) => {
			expect(url).toBe("http://127.0.0.1:1234/v1/models");
			return Response.json({
				data: [
					{ id: "local-chat-model" },
					{ id: "local-chat-model" },
					{ id: "text-embedding-nomic-embed-text-v1.5" },
				],
			});
		},
	);
	expect(ids).toEqual(["local-chat-model"]);
});

test("reports a plain error when a model list endpoint returns HTML", async () => {
	await expect(
		listLocalModels(
			{ provider: "lmstudio", port: 1235 },
			async () =>
				new Response("<html>Not a model server</html>", {
					headers: { "Content-Type": "text/html" },
				}),
		),
	).rejects.toThrow(
		/^LM Studio on port 1235 did not answer like a model server\.$/,
	);
});

test("reports a plain error when Ollama returns a non-array model list", async () => {
	await expect(
		listLocalModels({ provider: "ollama", port: 11438 }, async () =>
			Response.json({ models: {} }),
		),
	).rejects.toThrow(
		/^Ollama on port 11438 did not answer like a model server\.$/,
	);
});

test("reports a plain error when an OpenAI-compatible model list is not an array", async () => {
	await expect(
		listLocalModels({ provider: "compatible", port: 8081 }, async () =>
			Response.json({ data: {} }),
		),
	).rejects.toThrow(
		/^OpenAI-compatible server on port 8081 did not answer like a model server\.$/,
	);
});

test("delivers text incrementally, even with a split UTF-8 character and SSE boundary", async () => {
	const encoder = new TextEncoder();
	const first = encoder.encode(
		'data: {"choices":[{"delta":{"content":"Hello 🌱"}}]}\r\n\r\n',
	);
	const split = first.indexOf(0xf0) + 1;
	let push!: ReadableStreamDefaultController<Uint8Array>;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			push = controller;
		},
	});
	const seen: string[] = [];
	const reply = streamLocalModelReply(
		{
			provider: "lmstudio",
			port: 1234,
			model: "local-chat-model",
			messages: [{ role: "user", content: "Hello" }],
		},
		(text) => seen.push(text),
		new AbortController().signal,
		async (url, init) => {
			expect(url).toBe("http://127.0.0.1:1234/v1/chat/completions");
			expect(init?.redirect).toBe("error");
			expect(JSON.parse(String(init?.body))).toMatchObject({
				model: "local-chat-model",
				stream: true,
			});
			return new Response(stream, {
				headers: { "Content-Type": "text/event-stream" },
			});
		},
	);
	push.enqueue(first.slice(0, split));
	push.enqueue(first.slice(split, -1));
	push.enqueue(first.slice(-1));
	await Bun.sleep(0);
	expect(seen).toEqual(["Hello 🌱"]);
	push.enqueue(
		encoder.encode(
			'data: {"choices":[{"delta":{"content":" there"}}]}\n\ndata: [DONE]\n\n',
		),
	);
	expect(await reply).toBe("Hello 🌱 there");
});

test("reports a dropped stream without silently dispatching another request", async () => {
	let requests = 0;
	const reply = streamLocalModelReply(
		{
			provider: "ollama",
			port: 11434,
			model: "smollm2:135m",
			messages: [{ role: "user", content: "Hello" }],
		},
		() => {},
		new AbortController().signal,
		async () => {
			requests++;
			return new Response(
				'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
				{
					headers: { "Content-Type": "text/event-stream" },
				},
			);
		},
	);
	await expect(reply).rejects.toThrow("closed before the reply finished");
	expect(requests).toBe(1);
});
