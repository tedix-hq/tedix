import { expect, test } from "bun:test";
import {
	downloadScreenModel,
	listLocalModels,
	SCREEN_MODEL,
	streamLocalModelReply,
} from "./local-model-client";
import { ollamaMemoryNotice } from "./local-model-memory";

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

test("identifies the server when model discovery returns HTML", async () => {
	await expect(
		listLocalModels(
			{ provider: "lmstudio", port: 1235 },
			async () => new Response("<html>Not a model server</html>"),
		),
	).rejects.toThrow(/LM Studio.*\b1235\b/);
});

test("identifies the server when valid JSON contains a non-array model list", async () => {
	await expect(
		listLocalModels({ provider: "compatible", port: 8081 }, async () =>
			Response.json({ data: {} }),
		),
	).rejects.toThrow(/OpenAI-compatible.*\b8081\b/);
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
	const seen: string[] = [];
	const reply = streamLocalModelReply(
		{
			provider: "lmstudio",
			port: 1234,
			model: "smollm2:135m",
			messages: [{ role: "user", content: "Hello" }],
		},
		(text) => seen.push(text),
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
	await expect(reply).rejects.toThrow();
	expect(seen).toEqual(["partial"]);
	expect(requests).toBe(1);
});

test("says when the length limit cut a reply short, and not after a normal stop", async () => {
	const finish = (reason: string) =>
		streamLocalModelReply(
			{
				provider: "lmstudio",
				port: 1234,
				model: "smollm2:135m",
				messages: [{ role: "user", content: "Hello" }],
			},
			() => {},
			new AbortController().signal,
			async () =>
				new Response(
					`data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"${reason}"}]}\n\ndata: [DONE]\n\n`,
					{ headers: { "Content-Type": "text/event-stream" } },
				),
		);
	expect(await finish("length")).toBe(
		"This reply was cut short by the length limit. Try a shorter question.\n\npartial",
	);
	expect(await finish("stop")).toBe("partial");
});

test("warns about an Ollama model this Mac is too small for, without loading it", async () => {
	const GIB = 1024 ** 3;
	const asked = new Set<string>();
	let running: unknown[] = [];
	// Values Ollama 0.40.26 reported for this model.
	const answers: Record<string, () => unknown> = {
		"/api/ps": () => ({ models: running }),
		"/api/tags": () => ({
			models: [
				{ name: "qwen3:4b-instruct", size: 2_497_293_803, digest: "qwen" },
			],
		}),
		"/api/show": () => ({
			model_info: {
				"general.architecture": "qwen3",
				"qwen3.attention.head_count": 32,
				"qwen3.attention.head_count_kv": 8,
				"qwen3.attention.key_length": 128,
				"qwen3.attention.value_length": 128,
				"qwen3.block_count": 36,
				"qwen3.context_length": 262_144,
			},
		}),
	};
	const notice = (gib: number) =>
		ollamaMemoryNotice(
			11439,
			["qwen3:4b-instruct"],
			async (url) => {
				const { pathname } = new URL(url);
				asked.add(pathname);
				return Response.json(answers[pathname]!());
			},
			gib * GIB,
		);
	expect(await notice(8)).toContain("qwen3:4b-instruct about 7 GB");
	expect(await notice(16)).toBeUndefined();

	// Another app loaded it with the largest context.
	running = [{ name: "qwen3:4b-instruct", size: 41_600_000_000 }];
	expect(await notice(64)).toContain("is using about 39 GB");
	expect([...asked].sort()).toEqual(["/api/ps", "/api/show", "/api/tags"]);
});

test("downloads the screen model, and an early end is no success", async () => {
	const seen: number[] = [];
	const pull = (lines: object[]) =>
		downloadScreenModel(
			11438,
			(part) => seen.push(part),
			new AbortController().signal,
			async (url, init) => {
				expect(url).toBe("http://127.0.0.1:11438/api/pull");
				expect(JSON.parse(String(init.body)).model).toBe(SCREEN_MODEL.id);
				const text = lines.map((line) => JSON.stringify(line)).join("\n");
				// Lines arrive in pieces.
				return new Response(
					new ReadableStream({
						start(stream) {
							for (let i = 0; i < text.length; i += 7)
								stream.enqueue(new TextEncoder().encode(text.slice(i, i + 7)));
							stream.close();
						},
					}),
				);
			},
		);
	const half = { digest: "a", completed: SCREEN_MODEL.bytes / 2 };
	const rest = { digest: "b", completed: SCREEN_MODEL.bytes / 2 };
	await pull([
		{ status: "pulling manifest" },
		half,
		rest,
		{ status: "success" },
	]);
	expect(seen).toEqual([0.5, 1]);
	await expect(pull([half])).rejects.toThrow("before the download");
	await expect(pull([half, { error: "no space left" }])).rejects.toThrow(
		"no space left",
	);
});
