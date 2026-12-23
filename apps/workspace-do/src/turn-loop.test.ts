import { describe, expect, mock, test } from "bun:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
	AssistantMessageEventStream,
	type AssistantMessage,
} from "@earendil-works/pi-ai";
import type { Context, Message } from "@earendil-works/pi-ai";
import type { ModelPort } from "./model";
import { RUN_CODE_TOOL } from "./prompt";
import type { SandboxRunResult } from "./runtime";
import { sandboxTimeoutError } from "./sandbox";
import { closeOpenToolCalls } from "./turn-compaction";
import {
	runTurn,
	type TurnInput,
	type TurnPorts,
	type TurnProgress,
} from "./turn-loop";
import { STEP_DETAIL_CHARS } from "./turn-tool-results";

function fauxModel(...responses: AssistantMessage[]) {
	const core = createFauxCore({ tokensPerSecond: 0 });
	core.setResponses(responses);
	const model: ModelPort = {
		id: "faux",
		contextWindow: 128_000,
		maxOutputTokens: 4_000,
		stream: (context: Context, options) =>
			core.streamSimple(
				core.getModel(),
				// normalizeContext is what the real port does; faux accepts the same shape.
				{
					messages: [
						{
							role: "system",
							content: context.systemPrompt ?? "",
							toolsAdded: context.tools,
							timestamp: 0,
						},
						...context.messages,
					],
				} as never,
				{ signal: options?.signal },
			),
	};
	return { core, model };
}

function measuredModel(messages: AssistantMessage[]): ModelPort {
	return {
		id: "faux",
		contextWindow: 128_000,
		maxOutputTokens: 4000,
		stream() {
			const message = messages.shift();
			if (!message) throw new Error("No scripted response remains");
			const stream = new AssistantMessageEventStream();
			stream.end(message);
			return stream;
		},
	};
}

function measuredMessage(
	content: Parameters<typeof fauxAssistantMessage>[0],
	input: number,
	output: number,
	cached: number,
	cacheWrite = 0,
): AssistantMessage {
	return {
		...fauxAssistantMessage(content),
		usage: {
			input,
			output,
			cacheRead: cached,
			cacheWrite,
			totalTokens: input + output + cached + cacheWrite,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function recordPrompts(model: ModelPort) {
	const prompts: Context[] = [];
	const stream = model.stream;
	model.stream = (context, options) => {
		prompts.push({ ...context, messages: [...context.messages] });
		return stream(context, options);
	};
	return prompts;
}

const runCall = (code: string) =>
	fauxAssistantMessage(fauxToolCall(RUN_CODE_TOOL, { code }), {
		stopReason: "toolUse",
	});
const measuredRunCall = (input: number, output: number, cached: number) => ({
	...measuredMessage(
		fauxToolCall(RUN_CODE_TOOL, { code: "export default () => 1" }),
		input,
		output,
		cached,
	),
	stopReason: "toolUse" as const,
});
const providerError = (errorMessage: string) =>
	fauxAssistantMessage([], { stopReason: "error", errorMessage });
const reasoningOnly = () => ({
	...measuredMessage([fauxThinking("Thinking")], 10, 16_000, 0),
	stopReason: "length" as const,
});
const user = (content: string, timestamp = 0): Message => ({
	role: "user",
	content,
	timestamp,
});
const toolResult = (toolCallId: string, text: string): Message => ({
	role: "toolResult",
	toolCallId,
	toolName: RUN_CODE_TOOL,
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 0,
});
const finished = async (): Promise<SandboxRunResult> => ({
	ok: true,
	result: 1,
	logs: [],
	durationMs: 0,
});

function ports(model: ModelPort, extra: Partial<TurnPorts> = {}): TurnPorts {
	return {
		model,
		runCode: finished,
		emit: () => {},
		summarize: async () => ({ summary: "", usage: null }),
		...extra,
	};
}

function input(userText: string, extra: Partial<TurnInput> = {}): TurnInput {
	return { turnId: "t", systemPrompt: "sys", history: [], userText, ...extra };
}

function savedMessages(saved: TurnProgress[]) {
	return saved.flatMap((progress) => progress.messages);
}

function expectValidToolPairs(messages: Message[]) {
	const pending = new Set<string>();
	for (const message of messages) {
		if (message.role === "toolResult") {
			expect(pending.delete(message.toolCallId)).toBe(true);
		} else {
			expect(pending.size).toBe(0);
			if (message.role === "assistant")
				for (const block of message.content)
					if (block.type === "toolCall") pending.add(block.id);
		}
	}
	expect(pending.size).toBe(0);
}

describe("runTurn", () => {
	test("runs code, feeds the result back, answers; events are ordered", async () => {
		const { model } = fauxModel(
			runCall(
				"export default async (env) => (await env.work.listOpen()).length",
			),
			fauxAssistantMessage(fauxText("There are 3 open Work items.")),
		);
		const ran: string[] = [];
		const events: string[] = [];
		const details: Record<string, Record<string, unknown> | undefined> = {};
		const result = await runTurn(
			ports(model, {
				runCode: async (code) => {
					ran.push(code);
					return { ok: true, result: 3, logs: [], durationMs: 2 };
				},
				emit: (event) => {
					events.push(event.type);
					details[event.type] = event.data;
				},
			}),
			input("How many open items?"),
		);
		expect(result.text).toBe("There are 3 open Work items.");
		expect(result.stopReason).toBe("answered");
		expect(result.steps).toBe(2);
		expect(ran).toHaveLength(1);
		expect(result.appended.map((m) => m.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(events.slice(0, 5)).toEqual([
			"model_started",
			"step_started",
			"tool_call_started",
			"usage_updated",
			"step_finished",
		]);
		expect(events).toContain("text_delta");
		// The chat can show what ran and what came back.
		// The step shows from the first token of the code, under one id.
		expect(details.tool_call_started?.toolCallId).toBe(
			details.code_started?.toolCallId,
		);
		expect(details.code_started?.code).toBe(ran[0]);
		expect(details.code_finished?.result).toBe("return value:\n3");
	});

	test("a message sent while the turn works joins it before the next model call", async () => {
		const { model } = fauxModel(
			runCall("export default async () => 1"),
			fauxAssistantMessage(fauxText("Done, in euros.")),
		);
		const prompts = recordPrompts(model);
		const waiting = [{ id: "m1", text: "Use euros" }];
		let asked = 0;
		const saved: TurnProgress[] = [];
		const result = await runTurn(
			ports(model, {
				save: (progress) => {
					saved.push(progress);
				},
				takeAdded: () => {
					asked += 1;
					return waiting.splice(0);
				},
			}),
			input("Total"),
		);
		expect(
			prompts.map((prompt) =>
				prompt.messages.flatMap((message) =>
					message.role === "user" && typeof message.content === "string"
						? [message.content]
						: [],
				),
			),
		).toEqual([["Total"], ["Total", "Use euros"]]);
		expect(result.text).toBe("Done, in euros.");
		expect(result.addedMessages).toBe(1);
		expect(result.appended.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"user",
			"assistant",
		]);
		// Asked once, after the tool round; the answer ends the turn unasked.
		expect(asked).toBe(1);
		// The host stored the added message when it handed it over.
		expect(savedMessages(saved).map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
	});

	test("an approval refusal does not end the turn; the model goes on", async () => {
		const { model } = fauxModel(
			runCall("export default async (env) => env.outputs.create({})"),
			fauxAssistantMessage(
				fauxText("The new doc waits for your approval; the summary is below."),
			),
		);
		const events: string[] = [];
		const result = await runTurn(
			ports(model, {
				runCode: async () => ({
					ok: false,
					logs: [],
					error: "Approval required: approval_pending",
					durationMs: 1,
				}),
				emit: (event) => {
					events.push(event.type);
				},
			}),
			input("Create a doc"),
		);
		expect(result.stopReason).toBe("answered");
		expect(result.approvalsRequested).toBe(1);
		expect(result.text).toBe(
			"The new doc waits for your approval; the summary is below.",
		);
		expect(events).toContain("approval_required");
	});

	test("compacts between a call and its results, then replays the saved history", async () => {
		const call = (id: string) =>
			fauxToolCall(RUN_CODE_TOOL, { code: "read status" }, { id });
		const resultMessage = (id: string) => toolResult(id, "3 open items");
		let stored: Message[] = Array.from({ length: 60 }, (_, i) =>
			i % 2
				? fauxAssistantMessage(fauxText("x".repeat(9_000)))
				: user("x".repeat(9_000), i),
		);
		stored[41] = fauxAssistantMessage([call("a"), call("b")]);
		stored[42] = resultMessage("a");
		stored[43] = resultMessage("b");
		stored[47] = fauxAssistantMessage(call("kept"));
		stored[48] = resultMessage("kept");
		stored[0] = resultMessage("lost-a");
		stored[1] = resultMessage("lost-b");
		// An interrupted older turn also needs repair, without shifting row deletion.
		stored[5] = fauxAssistantMessage(call("interrupted"));
		const model = measuredModel([
			fauxAssistantMessage(fauxText("3 open items")),
			fauxAssistantMessage(fauxText("Still 3 open items")),
		]);
		let summaries = 0;
		const turnPorts = ports(
			{
				...model,
				stream(context: Context) {
					expectValidToolPairs(context.messages);
					expect(context.messages).toContainEqual(resultMessage("kept"));
					return model.stream(context);
				},
			},
			{
				summarize: async (messages, priorSummary) => {
					summaries += 1;
					expect(priorSummary).toBe("previous summary");
					expectValidToolPairs(messages);
					expect(messages).toContainEqual(resultMessage("a"));
					expect(messages).toContainEqual(resultMessage("b"));
					return { summary: "Earlier status reads", usage: null };
				},
				save: (progress) => {
					if (progress.compaction)
						stored = stored.slice(progress.compaction.droppedMessages);
					stored.push(...progress.messages);
				},
			},
		);
		const first = await runTurn(
			turnPorts,
			input("Status?", { history: stored, priorSummary: "previous summary" }),
		);
		expect(first.text).toBe("3 open items");
		expect(first.compaction).toMatchObject({
			summary: "Earlier status reads",
			droppedMessages: 44,
		});
		expectValidToolPairs(stored);
		const second = await runTurn(
			turnPorts,
			input("And now?", {
				history: stored,
				priorSummary: first.compaction?.summary,
			}),
		);
		expect(second.text).toBe("Still 3 open items");
		expect(summaries).toBe(1);
	});

	test("answers again when persisted history contains an orphan tool result", async () => {
		const orphan = toolResult("lost-call", "old status");
		const model = measuredModel([
			fauxAssistantMessage(fauxText("Status read succeeded")),
		]);
		const result = await runTurn(
			ports(
				{
					...model,
					stream(context: Context) {
						expectValidToolPairs(context.messages);
						expect(context.messages).not.toContainEqual(orphan);
						return model.stream(context);
					},
				},
				{
					summarize: async () => {
						throw new Error("Short history needs no compaction");
					},
				},
			),
			input("Try the status read again", {
				history: [orphan, user("Status?", 1)],
			}),
		);
		expect(result.text).toBe("Status read succeeded");
	});
});

describe("usage", () => {
	test("turn totals include every model step and compaction without double-counting cache", async () => {
		const model = measuredModel([
			measuredRunCall(100, 10, 40),
			measuredMessage(fauxText("Done"), 200, 20, 60),
		]);
		const updates: unknown[] = [];
		const result = await runTurn(
			ports(
				{ ...model, contextWindow: 1000 },
				{
					emit: (event) => {
						if (event.type === "usage_updated") updates.push(event.data?.usage);
					},
					summarize: async () => ({
						summary: "Earlier context",
						usage: measuredMessage("summary", 50, 5, 10, 7).usage,
					}),
				},
			),
			input("Go", {
				history: Array.from({ length: 4 }, (_, i) => user("x".repeat(2000), i)),
			}),
		);
		expect(result.usage).toEqual({
			input: 350,
			output: 35,
			cacheRead: 110,
			cacheWrite: 7,
			partial: false,
		});
		expect(result.model).toBe("faux");
		expect(updates).toHaveLength(3);
		expect(updates.at(-1)).toMatchObject({ inputTokens: 467 });
	});

	test.each([true, false])(
		"SDK default zeroes are unknown; provider-reported zeroes are real (receipt=%s)",
		async (usageReported) => {
			const model = measuredModel([measuredMessage("Done", 0, 0, 0)]);
			const result = await runTurn(
				ports({
					...model,
					responseMetadata: () => ({
						model: "provider-snapshot",
						usageReported,
					}),
				}),
				input("Hi"),
			);
			expect(result.model).toBe("provider-snapshot");
			const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
			expect(result.usage).toEqual(
				usageReported ? { ...zero, partial: false } : null,
			);
		},
	);
});

describe("a model reply that cannot finish the turn", () => {
	test("a refused credit admission ends the turn with the refusal, not the SDK error", async () => {
		const refusal =
			"You reached the monthly credit cap an admin set for you. (member_monthly_credit_cap_reached)";
		const model = {
			...measuredModel([providerError("Connection error.")]),
			admissionRefusal: () => refusal,
		};
		await expect(runTurn(ports(model), input("Hi"))).rejects.toThrow(refusal);
	});

	test("a reply that spent its output budget reasoning fails the turn instead of finishing it empty", async () => {
		const saved: TurnProgress[] = [];
		const turn = runTurn(
			ports(measuredModel([reasoningOnly(), reasoningOnly()]), {
				save: async (progress) => {
					saved.push(progress);
				},
			}),
			input("Hi"),
		);
		await expect(turn).rejects.toThrow(
			/^model returned no answer: .* stopped with "length" after 16000 output tokens, all of them reasoning$/,
		);
		// Only the person's message is kept; the empty reply joins no later prompt.
		expect(savedMessages(saved)).toHaveLength(1);
	});

	test("gateway recovery cannot repeat a tool call even if the server ignores the missing tools", async () => {
		const model = measuredModel([
			measuredRunCall(10, 2, 0),
			reasoningOnly(),
			measuredRunCall(10, 2, 0),
		]);
		const prompts = recordPrompts(model);
		const code = mock(async () => ({
			ok: false as const,
			error: "Approval required",
			logs: [],
			durationMs: 0,
		}));
		await expect(
			runTurn(
				ports({ ...model, id: "gateway/fixture/model" }, { runCode: code }),
				input("Please make the change."),
			),
		).rejects.toThrow(/^model returned no answer/);
		expect(code).toHaveBeenCalledTimes(1);
		expect(prompts[2]!.tools).toBeUndefined();
		expect(prompts[2]!.messages.at(-1)?.role).toBe("toolResult");
	});

	test("an empty answer after compaction retries without the summary and keeps the held tool call", async () => {
		const model = measuredModel([
			measuredRunCall(10, 2, 0),
			reasoningOnly(),
			measuredMessage(
				[{ type: "text", text: "The change is waiting for approval." }],
				10,
				8,
				0,
			),
		]);
		model.contextWindow = 1000;
		model.maxOutputTokens = 100;
		const prompts = recordPrompts(model);
		const code = mock(async () => ({
			ok: false as const,
			error: "Approval required",
			logs: [],
			durationMs: 0,
		}));
		const result = await runTurn(
			ports(model, {
				runCode: code,
				summarize: async () => ({
					summary: "Previously discussed a change.",
					usage: null,
				}),
			}),
			input("Please make the change.", {
				history: Array.from({ length: 16 }, (_, timestamp) =>
					user("history ".repeat(40), timestamp),
				),
			}),
		);
		expect(result.compaction?.droppedMessages).toBeGreaterThan(0);
		expect(result.text).toBe("The change is waiting for approval.");
		expect(code).toHaveBeenCalledTimes(1);
		expect(prompts[1]!.systemPrompt).toContain(
			"Previously discussed a change.",
		);
		expect(prompts[2]!.systemPrompt).not.toContain(
			"Previously discussed a change.",
		);
		expect(prompts[2]!.messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
		]);
	});

	test("a saved summary cannot poison the retry of a later turn", async () => {
		const model = measuredModel([
			reasoningOnly(),
			fauxAssistantMessage(fauxText("Here is the current status.")),
		]);
		const prompts = recordPrompts(model);
		const result = await runTurn(
			ports(model, {
				summarize: async () => {
					throw new Error("Short history needs no compaction");
				},
			}),
			input("What is the current status?", {
				systemPrompt: "Workspace rules",
				priorSummary: "Saved summary",
				history: [user("Earlier question")],
			}),
		);
		expect(result.text).toBe("Here is the current status.");
		expect(prompts[0]!.systemPrompt).toContain("Saved summary");
		expect(prompts[1]!.systemPrompt).not.toContain("Saved summary");
		expect(prompts[1]!.messages).toEqual([
			expect.objectContaining({ content: "What is the current status?" }),
		]);
	});

	test("model transparency preserves the tool-step and output-token limits", async () => {
		const model = measuredModel(
			Array.from({ length: 24 }, () => measuredRunCall(10, 2, 0)),
		);
		let calls = 0;
		let runs = 0;
		const result = await runTurn(
			ports(
				{
					...model,
					stream(context, options) {
						calls += 1;
						expect(options?.maxTokens).toBe(4000);
						return model.stream(context, options);
					},
				},
				{
					runCode: async () => {
						runs += 1;
						return finished();
					},
				},
			),
			input("Go"),
		);
		expect(calls).toBe(24);
		expect(runs).toBe(24);
		expect(result.stopReason).toBe("step_ceiling");
		expect(result.usage?.input).toBe(240);
	});
});

describe("turn progress", () => {
	test("a later model failure keeps the saved steps, a failed call and their usage as partial", async () => {
		const model = measuredModel([
			measuredRunCall(100, 10, 40),
			providerError("Provider failed"),
		]);
		const saved: TurnProgress[] = [];
		let last: unknown;
		await expect(
			runTurn(
				ports(model, {
					runCode: () => Promise.reject("sandbox unavailable"),
					emit: (event) => {
						if (event.type === "usage_updated")
							last = structuredClone(event.data?.usage);
					},
					save: (progress) => {
						saved.push(progress);
					},
				}),
				input("Write it"),
			),
		).rejects.toThrow("Provider failed");
		const messages = savedMessages(saved);
		expect(messages).toMatchObject([
			{ role: "user" },
			{ role: "assistant" },
			{ role: "toolResult", isError: true },
		]);
		expect(JSON.stringify(messages[2])).toContain("error: sandbox unavailable");
		expect(last).toEqual({
			inputTokens: 140,
			outputTokens: 10,
			cachedInputTokens: 40,
			partial: true,
		});
	});

	test("a stop during a tool call keeps its result and runs no further calls", async () => {
		const { model } = fauxModel(
			fauxAssistantMessage(
				[
					fauxToolCall(RUN_CODE_TOOL, { code: "first" }),
					fauxToolCall(RUN_CODE_TOOL, { code: "second" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(fauxText("should not be reached")),
		);
		const controller = new AbortController();
		const ran: string[] = [];
		const saved: TurnProgress[] = [];
		const result = await runTurn(
			ports(model, {
				runCode: async (code) => {
					ran.push(code);
					controller.abort();
					return { ok: true, result: "written", logs: [], durationMs: 0 };
				},
				save: (progress) => {
					saved.push(progress);
				},
				signal: controller.signal,
			}),
			input("Do both"),
		);
		expect(ran).toEqual(["first"]);
		expect(result.stopReason).toBe("aborted");
		const messages = savedMessages(saved);
		expect(messages.map((m) => m.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"toolResult",
		]);
		expect(JSON.stringify(messages[2])).toContain("written");
		expect(JSON.stringify(messages[3])).toContain(
			"Not run: the turn was stopped.",
		);
	});

	test("closes tool calls an interrupted turn left without a result", () => {
		const history = closeOpenToolCalls([
			user("Write it", 1),
			fauxAssistantMessage(
				[
					fauxToolCall(RUN_CODE_TOOL, { code: "a" }, { id: "call-a" }),
					fauxToolCall(RUN_CODE_TOOL, { code: "b" }, { id: "call-b" }),
				],
				{ stopReason: "toolUse" },
			),
			toolResult("call-a", "ok"),
			user("Continue", 3),
		]);
		expect(history.map((m) => m.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"toolResult",
			"user",
		]);
		expect(history[3]).toMatchObject({
			role: "toolResult",
			toolCallId: "call-b",
			isError: true,
		});
	});

	test("a result that cannot be saved ends the turn", async () => {
		const { model } = fauxModel(
			runCall("ok"),
			fauxAssistantMessage(fauxText("not reached")),
		);
		await expect(
			runTurn(
				ports(model, {
					save: (progress) => {
						if (progress.messages[0]?.role === "toolResult")
							throw new Error("storage is unavailable");
					},
				}),
				input("Go"),
			),
		).rejects.toThrow("storage is unavailable");
	});
});

test("every kind of failed call is saved as an error the model reads, and the turn answers", async () => {
	const { model } = fauxModel(
		fauxAssistantMessage(
			[
				fauxToolCall(RUN_CODE_TOOL, { code: "throws an Error" }),
				fauxToolCall(RUN_CODE_TOOL, { code: "throws a value" }),
				fauxToolCall(RUN_CODE_TOOL, { code: "reports a failure" }),
				fauxToolCall(RUN_CODE_TOOL, { code: "times out" }),
				fauxToolCall(RUN_CODE_TOOL, {}),
				fauxToolCall(RUN_CODE_TOOL, { code: 42 }),
				fauxToolCall("delete_everything", { sure: true }),
				fauxToolCall("describe_binding", { name: "nothing" }),
				fauxToolCall(RUN_CODE_TOOL, { code: "works" }),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(fauxText("Eight calls failed; the last one ran.")),
	);
	const ran: string[] = [];
	const saved: TurnProgress[] = [];
	const shown: Array<Record<string, unknown> | undefined> = [];
	const result = await runTurn(
		ports(model, {
			runCode: async (code): Promise<SandboxRunResult> => {
				ran.push(code);
				if (code === "throws an Error") throw new Error("loader is down");
				if (code === "throws a value") throw { reason: "quota" };
				if (code === "reports a failure")
					return {
						ok: false,
						logs: ["read the file"],
						error: "Revise failed: revision_conflict",
						durationMs: 1,
					};
				if (code === "times out")
					return {
						ok: false,
						logs: [],
						error: sandboxTimeoutError(60_000),
						durationMs: 60_000,
					};
				return {
					ok: true,
					result: `saved ${"x".repeat(20_000)}`,
					logs: [],
					durationMs: 1,
				};
			},
			emit: (event) => {
				if (event.type === "code_finished") shown.push(event.data);
			},
			save: (progress) => {
				saved.push(progress);
			},
		}),
		input("Try all"),
	);
	expect(result).toMatchObject({
		stopReason: "answered",
		text: "Eight calls failed; the last one ran.",
		steps: 2,
		approvalsRequested: 0,
	});
	// Arguments without code never reach the sandbox; a failure does not
	// skip the calls after it.
	expect(ran).toEqual([
		"throws an Error",
		"throws a value",
		"reports a failure",
		"times out",
		"works",
	]);
	const results = savedMessages(saved).filter(
		(message) => message.role === "toolResult",
	);
	expect(results.map((message) => message.isError)).toEqual([
		...Array(8).fill(true),
		false,
	]);
	const texts = results.map((message) => JSON.stringify(message.content));
	expect(texts[0]).toContain("error: loader is down");
	expect(texts[1]).toContain('The call threw {\\"reason\\":\\"quota\\"}');
	expect(texts[2]).toContain("read the file");
	expect(texts[2]).toContain("error: Revise failed: revision_conflict");
	expect(texts[3]).toContain("did not finish within 60 s");
	expect(texts[3]).toContain("Read the current state before you repeat");
	expect(texts[4]).toContain("Not run: run_code needs `code`");
	expect(texts[5]).toContain("Not run: run_code needs `code`");
	expect(texts[6]).toContain("Unknown tool delete_everything");
	expect(texts[7]).toContain('No binding named \\"nothing\\"');
	// The model gets a long result whole; the chat shows a few thousand characters.
	expect(texts[8]).toContain("saved");
	expect(texts[8]!.length).toBeGreaterThan(20_000);
	// The chat shows each run that started as a finished step, failed or not.
	expect(shown.map((data) => data?.ok)).toEqual([
		false,
		false,
		false,
		false,
		true,
	]);
	const long = String(shown[4]?.result);
	expect(long.length).toBeLessThan(STEP_DETAIL_CHARS + 100);
	expect(long).toContain("more characters not shown");
	// The model's next request carries all nine results.
	expect(result.appended.map((message) => message.role)).toEqual([
		"user",
		"assistant",
		...results.map(() => "toolResult"),
		"assistant",
	]);
});
