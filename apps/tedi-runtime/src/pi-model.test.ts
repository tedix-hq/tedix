const cases: Array<{ name: string; run: () => void | Promise<void> }> = [];
function test(name: string, run: () => void | Promise<void>) {
	cases.push({ name, run });
}
import assert from "node:assert/strict";
import type {
	LanguageModelV2,
	LanguageModelV2CallOptions,
	LanguageModelV2StreamPart,
	LanguageModelV3,
	LanguageModelV3StreamPart,
	LanguageModelV4,
	LanguageModelV4CallOptions,
	LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import type { Api, Model, AssistantMessage } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	Harness,
	MemoryStorage,
	createRegistry,
	defineExtension,
	hook,
	CompactionTask,
} from "@earendil-works/pi-durable";
import { PiTurnAccounting } from "./pi-turn-accounting";
import {
	conversationCompactionSettings,
	governedPiCompactionCompletion,
} from "./pi-compaction";
import { createTedixPiProvider } from "./pi-model";
import { withModelStreamDeadlines } from "@tedix/workers-ai/model-fallback";
import {
	sdkV2ToV3Prompt,
	piToSdkPrompt,
	encodeSdkProviderOptions,
} from "./pi-prompt-conversion";
import { estimateSdkPromptTokens } from "./pi-usage";

const model: Model<Api> = {
	id: "test",
	name: "test",
	provider: "tedix",
	api: "openai-completions",
	baseUrl: "",
	input: ["text", "image"],
	reasoning: true,
	contextWindow: 8192,
	maxTokens: 1000,
	cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 },
};
const context = normalizeContext({
	messages: [{ role: "user", content: "hello", timestamp: 1 }],
});
const assistant: AssistantMessage = {
	role: "assistant",
	timestamp: 2,
	api: model.api,
	provider: model.provider,
	model: model.id,
	stopReason: "toolUse",
	content: [],
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
};

function scriptedStream<Part>(parts: readonly Part[]) {
	return {
		stream: new ReadableStream<Part>({
			start(controller) {
				for (const part of parts) controller.enqueue(part);
				controller.close();
			},
		}),
	};
}

function v2(
	parts: LanguageModelV2StreamPart[],
	onDispatch?: (options: LanguageModelV2CallOptions) => void,
): LanguageModelV2 {
	return {
		specificationVersion: "v2",
		provider: "tedix",
		modelId: "test",
		supportedUrls: {},
		doGenerate: async () => {
			throw new Error("Unexpected generate");
		},
		doStream: async (options) => {
			onDispatch?.(options);
			return scriptedStream(parts);
		},
	};
}
const finish: LanguageModelV2StreamPart = {
	type: "finish",
	finishReason: "tool-calls",
	usage: {
		inputTokens: 12,
		outputTokens: 4,
		totalTokens: 16,
		cachedInputTokens: 2,
		reasoningTokens: 1,
	},
};

test("per-dispatch reservation precedes inference, and text/thinking/tool data and usage settle before done", async () => {
	const order: string[] = [];
	const sdk = v2(
		[
			{ type: "text-start", id: "t" },
			{ type: "text-delta", id: "t", delta: "Hello" },
			{ type: "text-end", id: "t" },
			{ type: "reasoning-start", id: "r" },
			{ type: "reasoning-delta", id: "r", delta: "Reason" },
			{ type: "reasoning-end", id: "r" },
			{ type: "tool-input-start", id: "c", toolName: "read" },
			{ type: "tool-input-delta", id: "c", delta: '{"x":1}' },
			{ type: "tool-input-end", id: "c" },
			{
				type: "tool-call",
				toolCallId: "c",
				toolName: "read",
				input: '{"x":1}',
			},
			finish,
		],
		() => order.push("dispatch"),
	);
	let settled: AssistantMessage | undefined;
	const provider = createTedixPiProvider({
		catalog: () => [model],
		resolveModel: () => sdk,
		prepare: async () => {
			order.push("reserve");
			return { receipt: "request-1" };
		},
		settled: async (receipt, message, measurement) => {
			assert.equal(receipt, "request-1");
			assert.equal(measurement.cacheReadTokens, 2);
			order.push("settle");
			settled = message;
		},
	});
	const stream = provider.streamSimple(model, context);
	let toolEnded = false;
	for await (const event of stream) {
		if (event.type === "toolcall_end") toolEnded = true;
		if (event.type === "done") order.push("done");
	}
	const result = await stream.result();
	assert.deepEqual(order, ["reserve", "dispatch", "settle", "done"]);
	assert.equal(result, settled);
	assert.equal(result.stopReason, "toolUse");
	assert.deepEqual(JSON.parse(JSON.stringify(result.content)), [
		{ type: "text", text: "Hello" },
		{ type: "thinking", thinking: "Reason" },
		{ type: "toolCall", id: "c", name: "read", arguments: { x: 1 } },
	]);
	assert.equal(result.usage.input, 10);
	assert.equal(result.usage.cacheRead, 2);
	assert.equal(result.usage.reasoning, 1);
	assert.ok(toolEnded);
});

test("V3 media output conversion and cache usage are retained", async () => {
	const prompt = sdkV2ToV3Prompt([
		{
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: "c",
					toolName: "read",
					output: {
						type: "content",
						value: [
							{ type: "media", data: "aGVsbG8=", mediaType: "image/png" },
						],
					},
				},
			],
		},
	]);
	assert.deepEqual(prompt[0], {
		role: "tool",
		content: [
			{
				type: "tool-result",
				toolCallId: "c",
				toolName: "read",
				output: {
					type: "content",
					value: [
						{ type: "image-data", data: "aGVsbG8=", mediaType: "image/png" },
					],
				},
			},
		],
	});
	const parts: LanguageModelV3StreamPart[] = [
		{
			type: "finish",
			finishReason: { unified: "stop", raw: "stop" },
			usage: {
				inputTokens: { total: 16, noCache: 10, cacheRead: 4, cacheWrite: 2 },
				outputTokens: { total: 6, text: 4, reasoning: 2 },
			},
		},
	];
	const sdk: LanguageModelV3 = {
		specificationVersion: "v3",
		provider: "tedix",
		modelId: "test",
		supportedUrls: {},
		doGenerate: async () => {
			throw new Error("Unexpected");
		},
		doStream: async () => scriptedStream(parts),
	};
	const result = await createTedixPiProvider({
		catalog: () => [model],
		resolveModel: () => sdk,
	})
		.streamSimple(model, context)
		.result();
	assert.deepEqual(
		{ ...result.usage, cost: undefined },
		{
			input: 10,
			output: 6,
			cacheRead: 4,
			cacheWrite: 2,
			reasoning: 2,
			totalTokens: 22,
			cost: undefined,
		},
	);
});

test("a stream error after finish preserves usage and overrides success", async () => {
	const result = await createTedixPiProvider({
		catalog: () => [model],
		resolveModel: () =>
			v2([finish, { type: "error", error: new Error("broken") }]),
	})
		.streamSimple(model, context)
		.result();
	assert.equal(result.stopReason, "error");
	assert.equal(result.errorMessage, "broken");
	assert.equal(result.usage.totalTokens, 16);
});

test("already cancelled request does not reserve or dispatch", async () => {
	const abort = new AbortController();
	abort.abort(new Error("cancelled"));
	let count = 0;
	const result = await createTedixPiProvider({
		catalog: () => [model],
		resolveModel: () => v2([], () => count++),
		prepare: async () => {
			count++;
			return {};
		},
	})
		.streamSimple(model, context, { signal: abort.signal })
		.result();
	assert.equal(count, 0);
	assert.equal(result.stopReason, "aborted");
});

test("a failed oversized Home attachment does not poison subsequent model requests", () => {
	const content =
		'Read this\n\nAttached file (untrusted source): "qa.txt"\namber fern\n' +
		"sample data\n".repeat(100000) +
		"end marker\nEnd attached file.\n";
	const previous = { role: "user" as const, content, timestamp: 1 };
	const current = content.slice(0, 20000) + "current end\nEnd attached file.\n";
	const { prompt } = piToSdkPrompt([
		previous,
		{ role: "user", content: current, timestamp: 2 },
	]);
	assert.ok(JSON.stringify(prompt).length < 50000);
	assert.match(
		JSON.stringify(prompt[0]),
		/amber fern.*shortened for replay.*end marker/,
	);
	assert.deepEqual(prompt[1], {
		role: "user",
		content: [{ type: "text", text: current }],
	});
	assert.equal(previous.content, content);
});

test("system section replacement removes stale instructions", () => {
	const { prompt } = piToSdkPrompt([
		{
			role: "system",
			content: "base",
			sections: { rules: "old" },
			timestamp: 0,
		},
		{ role: "user", content: "hello", timestamp: 1 },
		{ role: "system", content: "", sections: { rules: "new" }, timestamp: 2 },
	]);
	assert.equal(prompt[0]?.role, "system");
	if (prompt[0]?.role === "system") {
		assert.match(prompt[0].content, /new/);
		assert.doesNotMatch(prompt[0].content, /old/);
	}
});

test("tool registry insertion order does not change provider schemas", () => {
	const read = {
		name: "read",
		description: "Read",
		parameters: { type: "object" as const },
	};
	const list = { ...read, name: "list", description: "List" };
	const first = piToSdkPrompt([
		{ role: "system", content: "base", timestamp: 1, toolsAdded: [read, list] },
	]);
	const second = piToSdkPrompt([
		{ role: "system", content: "base", timestamp: 2, toolsAdded: [list, read] },
	]);
	assert.equal(first.tools.length, 2);
	assert.deepEqual(first.tools, second.tools);
});

test("a tool call with no result is replayed with an error result, and a stray result is dropped", () => {
	const { prompt } = piToSdkPrompt([
		{ role: "user", content: "go", timestamp: 1 },
		{
			...assistant,
			content: [
				{ type: "toolCall", id: "a", name: "read", arguments: {} },
				{ type: "toolCall", id: "b", name: "read", arguments: {} },
			],
		},
		{
			role: "toolResult",
			toolCallId: "a",
			toolName: "read",
			timestamp: 3,
			isError: false,
			content: [{ type: "text", text: "ok" }],
		},
		{ role: "user", content: "next", timestamp: 4 },
		{
			role: "toolResult",
			toolCallId: "gone",
			toolName: "read",
			timestamp: 5,
			isError: false,
			content: [{ type: "text", text: "late" }],
		},
	]);
	const results = prompt.flatMap((message) =>
		message.role === "tool" ? message.content : [],
	);
	assert.deepEqual(
		results.map((part) => part.toolCallId),
		["a", "b"],
	);
	assert.equal(results[1]?.output.type, "error-text");
	assert.equal(
		prompt[3]?.role,
		"tool",
		"repair must precede the next user turn",
	);
});

test("a stream that ends without a finish fails and settles with unknown usage", async () => {
	let measured: unknown;
	const result = await createTedixPiProvider({
		catalog: () => [model],
		resolveModel: () => v2([]),
		prepare: async () => ({ receipt: "reservation" }),
		settled: async (receipt, _message, measurement) => {
			assert.equal(receipt, "reservation");
			measured = measurement;
		},
	})
		.streamSimple(model, context)
		.result();
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage ?? "", /without a finish/);
	assert.deepEqual(measured, { usage: undefined, dispatched: true });
});

test("opaque provider continuity survives durable serialization and replay", async () => {
	const metadata = {
		azure: { reasoningItemId: "rs_1", encryptedContent: "opaque" },
	};
	const sdk = v2([
		{ type: "reasoning-start", id: "r", providerMetadata: metadata },
		{ type: "reasoning-delta", id: "r", delta: "private" },
		{ type: "reasoning-end", id: "r" },
		{
			type: "tool-call",
			toolCallId: "c",
			toolName: "read",
			input: "{}",
			providerMetadata: { azure: { itemId: "fc_1" } },
		},
		finish,
	]);
	const output = await createTedixPiProvider({
		catalog: () => [model],
		resolveModel: () => sdk,
	})
		.streamSimple(model, context)
		.result();
	const durable = JSON.parse(JSON.stringify(output)) as AssistantMessage;
	const replay = piToSdkPrompt([durable]).prompt;
	assert.equal(replay[0]?.role, "assistant");
	if (replay[0]?.role === "assistant") {
		assert.deepEqual(replay[0].content[0]?.providerOptions, metadata);
		assert.deepEqual(replay[0].content[1]?.providerOptions, {
			azure: { itemId: "fc_1" },
		});
	}
});

for (const cancelDuring of ["reservation", "context persistence"] as const) {
	test(`cancellation during ${cancelDuring} settles without dispatch`, async () => {
		const abort = new AbortController();
		const calls: string[] = [];
		const output = await createTedixPiProvider({
			catalog: () => [model],
			resolveModel: () => v2([finish], () => calls.push("dispatch")),
			prepare: async () => {
				if (cancelDuring === "reservation") abort.abort();
				return { receipt: "owned-attempt" };
			},
			beforeDispatch: async () => {
				calls.push("persist");
				abort.abort();
			},
			settled: async (receipt, _message, measurement) => {
				assert.equal(receipt, "owned-attempt");
				assert.deepEqual(measurement, { usage: undefined, dispatched: false });
				calls.push("settle");
			},
		})
			.streamSimple(model, context, { signal: abort.signal })
			.result();
		assert.equal(output.stopReason, "aborted");
		assert.deepEqual(
			calls,
			cancelDuring === "reservation" ? ["settle"] : ["persist", "settle"],
		);
	});
}

test("usage settlement failure fences success before terminal delivery", async () => {
	const output = await createTedixPiProvider({
		catalog: () => [model],
		resolveModel: () => v2([finish]),
		prepare: async () => ({ receipt: "r" }),
		settled: async () => {
			throw new Error("ledger unavailable");
		},
	})
		.streamSimple(model, context)
		.result();
	assert.equal(output.stopReason, "error");
	assert.match(output.errorMessage ?? "", /ledger unavailable/);
});

test("SDK V4 dispatch tags media and replays opaque reasoning metadata", async () => {
	let request: LanguageModelV4CallOptions | undefined;
	let measured: unknown;
	const metadata = {
		openai: {
			itemId: "opaque-item",
			reasoningEncryptedContent: "opaque-encrypted",
		},
	};
	const input = normalizeContext({
		messages: [
			{
				role: "user",
				timestamp: 1,
				content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
			},
			{
				...assistant,
				content: [
					{
						type: "thinking",
						thinking: "reasoning",
						thinkingSignature: encodeSdkProviderOptions(metadata),
					},
					{ type: "toolCall", id: "c", name: "read", arguments: {} },
				],
			},
			{
				role: "toolResult",
				toolCallId: "c",
				toolName: "read",
				timestamp: 3,
				isError: false,
				content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
			},
		],
	});
	const sdk: LanguageModelV4 = {
		specificationVersion: "v4",
		provider: "tedix",
		modelId: "test",
		supportedUrls: {},
		doGenerate: async () => {
			throw new Error("Unexpected generate");
		},
		doStream: async (options) => {
			request = options;
			return scriptedStream<LanguageModelV4StreamPart>([
				{
					type: "finish",
					finishReason: { unified: "stop", raw: "stop" },
					usage: {
						inputTokens: {
							total: 16,
							noCache: 10,
							cacheRead: 4,
							cacheWrite: 2,
						},
						outputTokens: { total: 6, text: 4, reasoning: 2 },
					},
				},
			]);
		},
	};
	const result = await createTedixPiProvider({
		catalog: () => [model],
		resolveModel: () => sdk,
		settled: async (_receipt, _message, measurement) => {
			measured = measurement.usage;
		},
	})
		.streamSimple(model, input)
		.result();
	assert.equal(result.stopReason, "stop");
	assert.deepEqual(measured, {
		inputTokens: 16,
		outputTokens: 6,
		totalTokens: 22,
	});
	assert.deepEqual(
		request?.prompt[1]?.role === "assistant" && request.prompt[1].content[0],
		{ type: "reasoning", text: "reasoning", providerOptions: metadata },
	);
	assert.equal(request?.prompt[0]?.role, "user");
	if (request?.prompt[0]?.role === "user") {
		const part = request.prompt[0].content[0];
		assert.equal(part?.type, "file");
		if (part?.type === "file")
			assert.deepEqual(part.data, {
				type: "data",
				data: Uint8Array.from([104, 101, 108, 108, 111]),
			});
	}
	assert.deepEqual(request?.prompt[2], {
		role: "tool",
		content: [
			{
				type: "tool-result",
				toolCallId: "c",
				toolName: "read",
				output: {
					type: "content",
					value: [
						{
							type: "file",
							data: { type: "data", data: "aGVsbG8=" },
							mediaType: "image/png",
						},
					],
				},
			},
		],
	});
});

const summaryParts: LanguageModelV2StreamPart[] = [
	{ type: "text-start", id: "summary" },
	{ type: "text-delta", id: "summary", delta: '{"summary":"retained"}' },
	{ type: "text-end", id: "summary" },
	{
		type: "finish",
		finishReason: "stop",
		usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
	},
];

test("interrupted dispatched compaction retains unknown usage rather than measured zero", async () => {
	let usage: unknown;
	const complete = governedPiCompactionCompletion({
		model,
		runId: () => "run",
		assertReady: () => undefined,
		resolveSdkModel: () =>
			v2([{ type: "error", error: new Error("network interrupted") }]),
		accounting: {
			prepareProviderAttempt: async () => ({
				ordinal: 1,
				providerAttempt: {
					runId: "run",
					attemptId: "original-provider-attempt",
				},
			}),
			recordProviderUsage: async (value) => {
				usage = value;
			},
		},
	});
	await assert.rejects(
		complete({
			env: {} as never,
			messages: [{ role: "user", content: "transcript" }],
		}),
		/network interrupted/,
	);
	assert.deepEqual(usage, {
		inputTokens: null,
		outputTokens: null,
		totalTokens: null,
	});
});

test("idle provider timeout aborts SDK and settles unknown usage before terminal despite hanging cancel", async () => {
	let cancelled = false;
	let sdkSignal: AbortSignal | undefined;
	const order: string[] = [];
	const sdk: LanguageModelV2 = {
		...v2([]),
		doStream: async (options) => {
			sdkSignal = options.abortSignal;
			return {
				stream: new ReadableStream<LanguageModelV2StreamPart>({
					start(controller) {
						controller.enqueue({ type: "text-start", id: "partial" });
						controller.enqueue({
							type: "text-delta",
							id: "partial",
							delta: "retained",
						});
					},
					cancel() {
						cancelled = true;
						return new Promise<void>(() => {});
					},
				}),
			};
		},
	};
	const provider = createTedixPiProvider({
		catalog: () => [model],
		resolveModel: () => sdk,
		idleTimeoutMs: 10,
		prepare: async () => ({ receipt: "owned" }),
		settled: async (receipt, message, measurement) => {
			assert.equal(receipt, "owned");
			assert.deepEqual(measurement, { usage: undefined, dispatched: true });
			assert.equal(message.stopReason, "error");
			await new Promise((resolve) => setTimeout(resolve, 5));
			order.push("receipt");
		},
	});
	const stream = provider.streamSimple(model, context, {});
	for await (const event of stream) {
		if (event.type === "error") order.push("terminal");
	}
	const result = await stream.result();
	assert.match(result.errorMessage ?? "", /idle timeout/);
	assert.equal(sdkSignal?.aborted, true);
	assert.equal(cancelled, true);
	assert.deepEqual(order, ["receipt", "terminal"]);
});
test("total stream deadline retains progress after a multi-tool round", async () => {
	const completedCalls = ["first", "second"].map((id) => ({
		type: "toolCall" as const,
		id,
		name: "read",
		arguments: {},
	}));
	const toolContext = normalizeContext({
		messages: [
			...context.messages,
			{ ...assistant, content: completedCalls },
			...completedCalls.map((call) => ({
				role: "toolResult" as const,
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text" as const, text: "Recorded result" }],
				isError: false,
				timestamp: 3,
			})),
		],
	});
	for (const sendPartial of [false, true]) {
		let signal: AbortSignal | undefined;
		let settled = false;
		const sdk: LanguageModelV2 = {
			...v2([]),
			doStream: async (options) => {
				signal = options.abortSignal;
				assert.equal(options.prompt.at(-1)?.role, "tool");
				return {
					stream: new ReadableStream<LanguageModelV2StreamPart>({
						start(controller) {
							if (!sendPartial) return;
							controller.enqueue({
								type: "tool-call",
								toolCallId: "unsettled",
								toolName: "read",
								input: "{}",
							});
							controller.enqueue({ type: "text-start", id: "progress" });
							controller.enqueue({
								type: "text-delta",
								id: "progress",
								delta: "Two checks finished.",
							});
						},
					}),
				};
			},
		};
		const bounded = withModelStreamDeadlines(sdk, "test", {
			totalMs: 25,
			firstOutputMs: 25,
			idleMs: 25,
		});
		const provider = createTedixPiProvider({
			retainProgressOnStreamDeadline: true,
			catalog: () => [model],
			resolveModel: () => bounded,
			settled: async (_receipt, message, measurement) => {
				assert.deepEqual(measurement, { usage: undefined, dispatched: true });
				assert.equal(
					message.content.some((part) => part.type === "toolCall"),
					false,
				);
				settled = true;
			},
		});
		const result = await provider.streamSimple(model, toolContext).result();
		assert.equal(signal?.aborted, true);
		assert.equal(settled, true);
		assert.equal(result.stopReason, "length", result.errorMessage);
		assert.deepEqual(
			result.content
				.filter((part) => part.type === "text")
				.map((part) => part.text),
			[
				...(sendPartial ? ["Two checks finished."] : []),
				"\n\nPartial result: the model reached its time limit. Any results from finished tool calls are retained.",
			],
		);
	}
});
test("idle provider header timeout settles actual dispatch without waiting for SDK", async () => {
	let sdkSignal: AbortSignal | undefined;
	let settled = false;
	const sdk: LanguageModelV2 = {
		...v2([]),
		doStream: (options) => {
			sdkSignal = options.abortSignal;
			return new Promise(() => {});
		},
	};
	const provider = createTedixPiProvider({
		catalog: () => [model],
		resolveModel: () => sdk,
		idleTimeoutMs: 10,
		prepare: async () => ({ receipt: "header" }),
		settled: async (receipt, _message, measurement) => {
			assert.equal(receipt, "header");
			assert.deepEqual(measurement, { usage: undefined, dispatched: true });
			settled = true;
		},
	});
	const result = await provider.streamSimple(model, context, {}).result();
	assert.match(result.errorMessage ?? "", /idle timeout/);
	assert.equal(sdkSignal?.aborted, true);
	assert.equal(settled, true);
});

test("binary prompt reservations include wire-sized media without expanding byte indexes", () => {
	const estimate = (data: Uint8Array | string) =>
		estimateSdkPromptTokens([
			{
				role: "user",
				content: [
					{
						type: "file",
						mediaType: "image/png",
						data,
					},
				],
			},
		]);
	// 1 MiB occupies 1,398,104 bytes when base64 encoded.
	const inline = estimate("a".repeat(1_398_104));
	const binary = estimate(new Uint8Array(1024 * 1024));
	assert.ok(inline > 400_000);
	assert.ok(binary >= inline && binary <= inline + 1);
});
test("delegated deadline aborts upstream inference and settles before terminal", async () => {
	let signal: AbortSignal | undefined;
	let settled = false;
	const sdk: LanguageModelV2 = {
		...v2([]),
		doStream: async (options) => {
			signal = options.abortSignal;
			return { stream: new ReadableStream<LanguageModelV2StreamPart>() };
		},
	};
	const provider = createTedixPiProvider({
		catalog: () => [model],
		resolveModel: () => sdk,
		deadlineAt: () => Date.now() + 20,
		prepare: async () => ({ receipt: "deadline" }),
		settled: async (_receipt, _message, measurement) => {
			assert.equal(measurement.dispatched, true);
			settled = true;
		},
	});
	const result = await provider.streamSimple(model, context, {}).result();
	assert.match(result.errorMessage!, /delegated wall-clock deadline/);
	assert.equal(signal?.aborted, true);
	assert.equal(settled, true);
});
test("direct Workers AI and Auto Router fallback both preserve distinct, replayable tool identities", async () => {
	for (const { providerName, streamed } of [
		"workers-ai",
		"cloudflare-auto",
	].flatMap((providerName) =>
		[false, true].map((streamed) => ({ providerName, streamed })),
	)) {
		const parts: LanguageModelV2StreamPart[] = [
			...(streamed
				? [
						{
							type: "tool-input-start" as const,
							id: "call_0_read",
							toolName: "read",
						},
					]
				: []),
			{
				type: "tool-call",
				toolCallId: "call_0_read",
				toolName: "read",
				input: "{}",
			},
			finish,
		];
		const sdk = { ...v2(parts), provider: providerName };
		const useFallback = providerName === "cloudflare-auto";
		const provider = createTedixPiProvider({
			catalog: () => [model],
			resolveModel: () => (useFallback ? v2([]) : sdk),
			prepare: async () => (useFallback ? { model: sdk } : {}),
		});
		const ids: string[] = [];
		for (let round = 0; round < 2; round++) {
			const output = await provider.streamSimple(model, context).result();
			const call = output.content.find((part) => part.type === "toolCall")!;
			ids.push(call.id);
			const durable = JSON.parse(JSON.stringify(output)) as AssistantMessage;
			const replay = piToSdkPrompt([
				durable,
				{
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 1,
				},
			]).prompt;
			assert.equal(
				replay[0]?.role === "assistant" &&
					replay[0].content[0]?.type === "tool-call" &&
					replay[0].content[0].toolCallId,
				call.id,
			);
			assert.equal(
				replay[1]?.role === "tool" && replay[1].content[0]?.toolCallId,
				call.id,
			);
		}
		assert.notEqual(ids[0], ids[1]);
	}
});
test("tool argument surrogates cannot poison later dispatches, including prepared prompts", async () => {
	const args = {
		nested: ["\uD800", "\uDC00", "😀", 42, null],
		["key\uD800"]: true,
	};
	const replay = normalizeContext({
		messages: [
			{
				...assistant,
				content: [
					{
						type: "toolCall",
						id: "call_fixture",
						name: "read",
						arguments: args,
					},
				],
			},
		],
	});
	for (const prepared of [false, true]) {
		const sdk = v2([{ ...finish, finishReason: "stop" }], ({ prompt }) => {
			const message = prompt.find((message) => message.role === "assistant");
			assert.equal(message?.role, "assistant");
			const part = message.content[0];
			assert.equal(part?.type, "tool-call");
			assert.deepEqual(part.input, {
				nested: ["�", "�", "😀", 42, null],
				"key�": true,
			});
		});
		const provider = createTedixPiProvider({
			catalog: () => [model],
			resolveModel: () => sdk,
			...(prepared
				? {
						prepare: async () => ({
							prompt: piToSdkPrompt(replay.messages).prompt,
						}),
					}
				: {}),
		});
		const result = await provider.streamSimple(model, replay).result();
		assert.equal(result.stopReason, "stop", result.errorMessage);
	}
	assert.equal(args.nested[0], "\uD800");
});
test("a prepared prompt is dispatched without translating the transcript's images again", async () => {
	// Undecodable on purpose: translating the transcript would throw in atob.
	const transcript = normalizeContext({
		messages: [
			{
				role: "user",
				content: [{ type: "image", data: "!", mimeType: "image/png" }],
				timestamp: 1,
			},
		],
	});
	const prompt = piToSdkPrompt(context.messages).prompt;
	let dispatched: LanguageModelV2CallOptions | undefined;
	const provider = createTedixPiProvider({
		catalog: () => [model],
		resolveModel: () =>
			v2([{ ...finish, finishReason: "stop" }], (call) => {
				dispatched = call;
			}),
		prepare: async () => ({ prompt }),
	});
	const result = await provider.streamSimple(model, transcript).result();
	assert.equal(result.stopReason, "stop", result.errorMessage);
	assert.deepEqual(dispatched?.prompt, prompt);
});
test("concurrent Claude 5.5 dispatches normalize persisted histories per model", async () => {
	const captured = new Map<string, LanguageModelV2CallOptions>();
	const makeSdk = (modelId: string): LanguageModelV2 => ({
		...v2([{ ...finish, finishReason: "stop" }], (call) =>
			captured.set(modelId, call),
		),
		provider: "anthropic",
		modelId,
	});
	const persistedPrompt: import("@ai-sdk/provider").LanguageModelV2Prompt = [
		{ role: "system", content: "current instructions" },
		{ role: "user", content: [{ type: "text", text: "step one" }] },
		{
			role: "assistant",
			content: [
				{ type: "reasoning", text: "model-bound thinking" },
				{ type: "text", text: "step one complete" },
			],
		},
		{ role: "user", content: [{ type: "text", text: "step two" }] },
	];
	const run = (modelId: string) =>
		createTedixPiProvider({
			catalog: () => [model],
			resolveModel: () => makeSdk(modelId),
			prepare: async () => ({
				prompt: persistedPrompt,
				callOptions: {
					temperature: 0.2,
					topP: 0.9,
					topK: 20,
					toolChoice: { type: "required" },
					providerOptions: {
						anthropic: {
							thinking: { type: "enabled", budget_tokens: 1024 },
							budget_tokens: 1024,
						},
					},
				},
			}),
		})
			.streamSimple(model, context)
			.result();
	await Promise.all([run("claude-opus-5-5"), run("claude-haiku-5-5")]);
	const opus = captured.get("claude-opus-5-5")!;
	assert.equal(opus.toolChoice?.type, "auto");
	assert.equal(opus.providerOptions?.anthropic?.thinking, undefined);
	assert.equal(opus.temperature, 0.2);
	const haiku = captured.get("claude-haiku-5-5")!;
	assert.equal(haiku.temperature, undefined);
	assert.equal(haiku.topP, undefined);
	assert.equal(haiku.topK, undefined);
	assert.equal(haiku.providerOptions?.anthropic?.budget_tokens, undefined);
	assert.equal(
		(haiku.providerOptions?.anthropic?.thinking as Record<string, unknown>)
			?.budget_tokens,
		undefined,
	);
	for (const call of captured.values())
		assert.equal(
			JSON.stringify(call.prompt).includes("model-bound thinking"),
			false,
		);
});

test("native threshold compaction cannot race a conversation reservation or usage receipt", async () => {
	for (const historyRows of [32, 45]) {
		const rows = new Map<string, unknown>();
		const receipts: Array<number | null> = [];
		const accounting = new PiTurnAccounting(
			{
				get: async (key: string) => structuredClone(rows.get(key)),
				put: async (key: string, value: unknown) => {
					rows.set(key, structuredClone(value));
				},
			} as Pick<DurableObjectStorage, "get" | "put">,
			{
				assertActive: async () => {},
				reserveStep: async () => {},
				recordStep: async ({ actualTokens }) => {
					receipts.push(actualTokens);
				},
			},
		);
		const selected = { ...model, contextWindow: 200_000 };
		const calls: string[] = [];
		const models = createModels();
		models.setProvider(
			createTedixPiProvider({
				catalog: () => [selected],
				resolveModel: () =>
					v2([{ ...finish, finishReason: "stop" }], () =>
						calls.push("conversation"),
					),
				prepare: async (_model, context) => {
					const { providerAttempt } = await accounting.prepareProviderAttempt(
						"run",
						{ messages: context.messages },
						{},
					);
					return { receipt: providerAttempt };
				},
				settled: async (receipt, _message, { usage }) => {
					assert.ok(usage);
					await accounting.recordProviderUsage(usage, [], receipt!);
				},
			}),
		);
		const complete = governedPiCompactionCompletion({
			model: selected,
			accounting,
			runId: () => "run",
			assertReady: () => {},
			resolveSdkModel: () => v2(summaryParts, () => calls.push("compaction")),
		});
		const extension = defineExtension({
			name: "compaction-regression",
			hooks: [
				hook(CompactionTask, {
					beforeCompact: async () => ({
						kind: "summary" as const,
						summary: await complete({
							env: {} as never,
							messages: [{ role: "user", content: "summarize history" }],
						}),
					}),
				}),
			],
		});
		const registry = createRegistry();
		registry.install(extension);
		const pi = await Harness.open(
			new MemoryStorage(),
			{
				models,
				registry,
				settings: {
					compaction: conversationCompactionSettings(selected.contextWindow),
					retry: { enabled: false, maxRetries: 0 },
				},
			},
			BACKGROUND_CONTEXT,
		);
		try {
			const conversation = await pi.root(BACKGROUND_CONTEXT, {
				agent: {
					model: { provider: selected.provider, modelId: selected.id },
					extensions: [extension],
				},
			});
			for (let index = 0; index < historyRows; index++) {
				await conversation.submit(
					{
						type: "write",
						entry: {
							kind: "fixture.history",
							model: [
								{ role: "user", content: "x".repeat(16_000), timestamp: index },
							],
						},
					},
					BACKGROUND_CONTEXT,
				);
			}
			const submission = await conversation.submit(
				{ type: "input", content: "answer" },
				BACKGROUND_CONTEXT,
			);
			const terminal = await submission.wait(BACKGROUND_CONTEXT);
			assert.equal(
				terminal.status,
				"done",
				JSON.stringify({
					terminal,
					checkpoint: await accounting.inspect("run"),
				}),
			);
			await pi.waitForIdle(BACKGROUND_CONTEXT);
			await accounting.assertComplete();
			assert.deepEqual(
				calls,
				historyRows === 32 ? ["conversation"] : ["compaction", "conversation"],
			);
			if (historyRows === 45) {
				const followup = await conversation.submit(
					{ type: "input", content: "continue" },
					BACKGROUND_CONTEXT,
				);
				assert.equal((await followup.wait(BACKGROUND_CONTEXT)).status, "done");
				await pi.waitForIdle(BACKGROUND_CONTEXT);
				await accounting.assertComplete();
				assert.deepEqual(
					calls,
					["compaction", "conversation", "conversation"],
					"Settled compaction must not repeat on a short follow-up",
				);
			}
			assert.deepEqual(receipts, historyRows === 32 ? [16] : [10, 16, 16]);
		} finally {
			await pi.close(BACKGROUND_CONTEXT);
		}
	}
});

test("tool-free compaction reserves before dispatch and settles the original attempt after ownership changes", async () => {
	let currentRun = "original";
	const original = { runId: "original", attemptId: "original-step" };
	const order: string[] = [];
	const complete = governedPiCompactionCompletion({
		model,
		runId: () => currentRun,
		assertReady: () => {
			order.push("authority");
		},
		resolveSdkModel: () =>
			v2(summaryParts, ({ toolChoice, tools }) => {
				order.push("dispatch");
				assert.deepEqual(toolChoice, { type: "none" });
				assert.deepEqual(tools, []);
				currentRun = "subsequent";
			}),
		accounting: {
			prepareProviderAttempt: async (runId, input) => {
				assert.equal(runId, original.runId);
				assert.ok(input.estimatedTokens! > 4000);
				order.push("reserve");
				return { ordinal: 1, providerAttempt: original };
			},
			recordProviderUsage: async (usage, _calls, attempt) => {
				assert.deepEqual(attempt, original);
				assert.deepEqual(usage, {
					inputTokens: 7,
					outputTokens: 3,
					totalTokens: 10,
				});
				order.push("settle");
			},
		},
	});
	assert.equal(
		await complete({
			env: {} as never,
			messages: [{ role: "user", content: "transcript" }],
		}),
		'{"summary":"retained"}',
	);
	assert.deepEqual(order, ["authority", "reserve", "dispatch", "settle"]);
});

for (const entry of cases) {
	await entry.run();
}
