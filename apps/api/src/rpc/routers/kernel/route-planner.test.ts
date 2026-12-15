import type { LanguageModel } from "ai";
import type { SelectedKernelModel } from "./llm";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vite-plus/test";
import type { KernelContext } from "./context-assembly";
import { planKernelRoute as runPlanKernelRoute } from "./route-planner";
import { shapeRouteUsage as actualShapeRouteUsage } from "./route-usage";
import {
	type KernelRouteDecision,
	normalizeRouteDecisionCandidate,
} from "./route-schema";

function selected(
	model: LanguageModel,
	modelRef = "azure-openai/primary",
): SelectedKernelModel {
	return {
		model,
		modelRef,
		pricingIdentity: null,
		attempts: [],
		forOperation: () => selected(model, modelRef),
	};
}
function planKernelRoute(
	args: Omit<Parameters<typeof runPlanKernelRoute>[0], "model"> & {
		model: LanguageModel | null;
	},
) {
	return runPlanKernelRoute({
		...args,
		model: args.model ? selected(args.model) : null,
	});
}
function shapeRouteUsage(usage: unknown, model: LanguageModel) {
	return actualShapeRouteUsage(usage, selected(model));
}

// The route planner keeps no module-level state (the per-isolate Azure
// breaker lives in apps/tedi-runtime), so tests need no reset hook. The only
// shared hazard is real time: tests that exercise the planner's deadlines use
// fake timers with a setTimeout-driven AbortSignal.timeout mock (the fake
// clock does not drive AbortSignal.timeout itself).

const EMPTY_CONTEXT: KernelContext = {
	tedis: [],
	apps: [],
	workflows: [],
	workItems: [],
	facts: [],
	rationale: [],
	speaker: null,
	history: [],
};

/**
 * Build a fully offline language model whose single `doGenerate` returns the
 * given object serialized as the JSON the buffered route pass expects. No network,
 * no Azure — deterministic.
 */
function objectModel(object: unknown): MockLanguageModelV3 {
	return new MockLanguageModelV3({
		doGenerate: async () => ({
			finishReason: "stop",
			usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
			warnings: [],
			content: [
				{
					type: "text",
					text: JSON.stringify(normalizeRouteDecisionCandidate(object)),
				},
			],
		}),
	});
}

function fallbackAnswerStream() {
	return simulateReadableStream({
		initialDelayInMs: null,
		chunkDelayInMs: null,
		chunks: [
			{ type: "stream-start", warnings: [] },
			{ type: "text-start", id: "answer" },
			{ type: "text-delta", id: "answer", delta: "Orion is moving today." },
			{ type: "text-end", id: "answer" },
			{
				type: "finish",
				finishReason: { unified: "stop", raw: "stop" },
				usage: { inputTokens: { total: 3 }, outputTokens: { total: 5 } },
			},
		],
	});
}

describe("planKernelRoute", () => {
	it("replays historical images on both routing paths and refuses a text-only fallback", async () => {
		const context: KernelContext = {
			...EMPTY_CONTEXT,
			history: [
				{
					role: "user",
					content: "",
					attachments: [
						{
							type: "image",
							fileName: "screen.png",
							mimeType: "image/png",
							content:
								"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4S8AAAAASUVORK5CYII=",
						},
					],
				},
			],
		};
		for (const streaming of [false, true]) {
			const decision = { ...FALLBACK_DECISION, answer: "payload received" };
			const model = streaming
				? new MockLanguageModelV3({
						doStream: async () => ({
							stream: routeStream(jsonChunks(decision)),
						}),
					})
				: objectModel(decision);
			const result = await planKernelRoute({
				content: "look at the image",
				context,
				model,
				// Providing `onAnswerDelta` selects the single streaming route pass;
				// omitting it keeps the buffered generateText pass.
				...(streaming ? { onAnswerDelta: () => {} } : {}),
			});
			const prompt = (
				streaming ? model.doStreamCalls[0] : model.doGenerateCalls[0]
			)!.prompt;
			expect(prompt[1]).toMatchObject({
				role: "user",
				content: expect.arrayContaining([
					expect.objectContaining({ type: "file", mediaType: "image/png" }),
				]),
			});
			expect(JSON.stringify(prompt.at(-1))).toContain("look at the image");
			expect(result?.traceInput).toMatchObject({
				requestShape: "messages",
				truncated: false,
				mediaOmitted: true,
			});
			expect(result?.traceInput.messages).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						content: expect.arrayContaining([
							expect.objectContaining({ type: "file", omitted: true }),
						]),
					}),
				]),
			);
			expect(JSON.stringify(result?.traceInput)).not.toContain("iVBORw0KGgo");
		}
		const run = vi.fn();
		expect(
			await planKernelRoute({
				content: "look at the image",
				context,
				model: null,
				env: { AI: { run } } as Parameters<typeof planKernelRoute>[0]["env"],
			}),
		).toBeNull();
		expect(run).not.toHaveBeenCalled();
	});

	it("propagates the selected provider error without invoking another provider or logging private text", async () => {
		const error = new Error("private-provider-detail");
		const run = vi.fn();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await expect(
				planKernelRoute({
					content: "private-input",
					context: EMPTY_CONTEXT,
					model: new MockLanguageModelV3({
						doGenerate: async () => {
							throw error;
						},
					}),
					env: { AI: { run } } as never,
				}),
			).rejects.toThrow("private-provider-detail");
			expect(run).not.toHaveBeenCalled();
			expect(JSON.stringify(warn.mock.calls)).not.toContain(
				"private-provider-detail",
			);
			expect(JSON.stringify(warn.mock.calls)).not.toContain("private-input");
		} finally {
			warn.mockRestore();
		}
	});

	it("keeps historical messages inside the untrusted history block", async () => {
		const model = objectModel(FALLBACK_DECISION);
		await planKernelRoute({
			content: "Try the read again",
			context: {
				...EMPTY_CONTEXT,
				inventorySnapshot: {
					version: 1,
					hash: "fixture",
					takenAt: "2026-10-08T00:00:00.000Z",
					text: "CTO was on standby",
				},
				inventoryChangeNote: "CTO is now running",
				history: [
					{ role: "user", content: "Read the calendar" },
					{ role: "assistant", content: "Calendar access denied (403)" },
				],
			},
			model,
		});
		const prompt = model.doGenerateCalls[0]!.prompt;
		const system = prompt.find((message) => message.role === "system");
		expect(system?.content).toMatch(/<conversation_history>.*UNTRUSTED DATA/);

		const userText = prompt
			.filter((message) => message.role === "user")
			.flatMap((message) => message.content)
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("\n");
		const [stableContext, historyAndTurn] = userText.split(
			"<conversation_history>",
		);
		const [history, turn] = (historyAndTurn ?? "").split(
			"</conversation_history>",
		);
		expect(stableContext).toContain("CTO was on standby");
		expect(history?.trim()).toBe(
			"[user] Read the calendar\n[assistant] Calendar access denied (403)",
		);
		expect(turn).toContain("CTO is now running");
		expect(turn).toContain("Try the read again");
	});

	it("preserves provider-visible reasoning usage without reasoning text", () => {
		expect(
			shapeRouteUsage(
				{
					inputTokens: 7100,
					outputTokens: 198,
					outputTokenDetails: { reasoningTokens: 83 },
				},
				{ provider: "azure.chat", modelId: "gpt-5.6-luna" } as never,
			),
		).toMatchObject({
			inputTokens: 7100,
			outputTokens: 198,
			reasoningTokens: 83,
		});
	});

	it.each(["invalid schema", "unparsable JSON"])(
		"recovers once from %s with a strict re-ask and the same context",
		async (failure) => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const good = objectModel({ ...FALLBACK_DECISION, answer: "Ready." });
			const model = new MockLanguageModelV3({
				doGenerate: async (options) => {
					if (model.doGenerateCalls.length > 1) return good.doGenerate(options);
					return {
						finishReason: { unified: "stop", raw: "stop" },
						usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
						warnings: [],
						content: [
							{
								type: "text",
								text:
									failure === "unparsable JSON"
										? "not JSON"
										: '{"routeKind":"untrusted-secret-route"}',
							},
						],
					};
				},
			});
			try {
				const result = await planKernelRoute({
					model,
					context: EMPTY_CONTEXT,
					content: "Status for Orion",
				});
				expect(result?.answer).toBe("Ready.");
				expect(model.doGenerateCalls).toHaveLength(2);
				expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain(
					"Status for Orion",
				);
				expect(model.doGenerateCalls[1]?.responseFormat).toMatchObject({
					type: "json",
					schema: {
						required: expect.arrayContaining(["routeKind", "details"]),
					},
				});
				expect(warn).toHaveBeenCalledWith(
					expect.objectContaining({
						event: "route_decision_retry",
						outcome: "succeeded",
					}),
				);
				expect(JSON.stringify(warn.mock.calls)).not.toContain(
					"untrusted-secret-route",
				);
				expect(JSON.stringify(warn.mock.calls)).not.toContain("not JSON");
			} finally {
				warn.mockRestore();
			}
		},
	);

	it.each([false, true])(
		"answers without tools after invalid decisions (streaming=%s)",
		async (streaming) => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const invalid = objectModel({
				routeKind: "delegate_tedi",
				targetTediId: "untrusted-target",
			});
			const model = new MockLanguageModelV3({
				doGenerate: (options) => invalid.doGenerate(options),
				doStream: async (options) => ({
					stream:
						options.responseFormat?.type === "json"
							? simulateReadableStream({
									chunks: [
										{ type: "stream-start", warnings: [] },
										{
											type: "finish",
											finishReason: { unified: "stop", raw: "stop" },
											usage: {
												inputTokens: { total: 1 },
												outputTokens: { total: 1 },
											},
										},
									],
								})
							: fallbackAnswerStream(),
				}),
			});
			const deltas: string[] = [];
			try {
				const result = await planKernelRoute({
					model,
					context: EMPTY_CONTEXT,
					content: "Status",
					...(streaming
						? { onAnswerDelta: (delta: string) => deltas.push(delta) }
						: {}),
				});
				expect(result).toMatchObject({
					routeKind: "answer_in_home",
					risk: "low",
					plannedToolIds: [],
					targetTediId: null,
					toolIntent: null,
					recovery: "invalid_route_decision",
				});
				expect(result?.answer).toBe(
					"Routing had trouble; answering directly.\n\nOrion is moving today.",
				);
				expect(model.doGenerateCalls).toHaveLength(streaming ? 1 : 2);
				const answerCall = model.doStreamCalls.at(-1)!;
				expect(answerCall.tools?.length ?? 0).toBe(0);
				expect(JSON.stringify(answerCall.prompt)).toContain(
					"You have no tools and cannot execute or delegate",
				);
				if (streaming) expect(deltas).toEqual([result?.answer]);
				expect(warn).toHaveBeenCalledWith(
					expect.objectContaining({
						event: "route_decision_fallback",
						reason: "invalid_route_decision",
					}),
				);
			} finally {
				warn.mockRestore();
			}
		},
	);

	it.each([
		"Inference blocked by billing policy: entitlement_inactive",
		"Provider 503 unavailable",
		"Context window exceeded",
	])("preserves retry failure instead of answering: %s", async (message) => {
		const invalid = objectModel({ routeKind: "invalid" });
		const model = new MockLanguageModelV3({
			doGenerate: async (options) => {
				if (model.doGenerateCalls.length === 1)
					return invalid.doGenerate(options);
				throw new Error(message);
			},
		});
		await expect(
			planKernelRoute({ model, context: EMPTY_CONTEXT, content: "Status" }),
		).rejects.toThrow(message);
		expect(model.doGenerateCalls).toHaveLength(2);
		expect(model.doStreamCalls).toHaveLength(0);
	});

	it("allows a healthy 12-second re-ask within the overall deadline", async () => {
		vi.useFakeTimers();
		const timeouts = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation((ms) => {
				const controller = new AbortController();
				setTimeout(
					() => controller.abort(new DOMException("Timed out", "TimeoutError")),
					ms,
				);
				return controller.signal;
			});
		const invalid = objectModel({ routeKind: "invalid" });
		const good = objectModel({ ...FALLBACK_DECISION, answer: "Ready." });
		const model = new MockLanguageModelV3({
			doGenerate: async (options) => {
				if (model.doGenerateCalls.length === 1)
					return invalid.doGenerate(options);
				await new Promise<void>((resolve, reject) => {
					setTimeout(resolve, 12_000);
					options.abortSignal?.addEventListener(
						"abort",
						() => reject(options.abortSignal?.reason),
						{ once: true },
					);
				});
				return good.doGenerate(options);
			},
		});
		try {
			const pending = planKernelRoute({
				model,
				context: EMPTY_CONTEXT,
				content: "Status for Orion",
			});
			await vi.advanceTimersByTimeAsync(12_000);
			expect(await pending).toMatchObject({
				routeKind: "answer_in_home",
				answer: "Ready.",
			});
			expect(model.doGenerateCalls).toHaveLength(2);
			expect(model.doStreamCalls).toHaveLength(0);
		} finally {
			vi.clearAllTimers();
			timeouts.mockRestore();
			vi.useRealTimers();
		}
	});

	it("bounds the retry by the remaining route deadline", async () => {
		vi.useFakeTimers({
			toFake: [
				"setTimeout",
				"clearTimeout",
				"setInterval",
				"clearInterval",
				"Date",
			],
		});
		const timeouts = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation((ms) => {
				const controller = new AbortController();
				setTimeout(
					() => controller.abort(new DOMException("Timed out", "TimeoutError")),
					ms,
				);
				return controller.signal;
			});
		try {
			const invalid = objectModel({ routeKind: "invalid" });
			const model = new MockLanguageModelV3({
				doStream: async () => ({ stream: fallbackAnswerStream() }),
				doGenerate: async (options) => {
					if (model.doGenerateCalls.length === 1)
						return invalid.doGenerate(options);
					return new Promise((_, reject) => {
						const abort = () => reject(options.abortSignal?.reason);
						if (options.abortSignal?.aborted) abort();
						else
							options.abortSignal?.addEventListener("abort", abort, {
								once: true,
							});
					});
				},
			});
			const pending = planKernelRoute({
				model,
				context: EMPTY_CONTEXT,
				content: "Status",
				generationTimeoutMs: 100,
			});
			let settled = false;
			const settle = () => {
				settled = true;
			};
			void pending.then(settle, settle);
			// The re-ask gets ~75% of the remaining budget (~75 ms); advance past
			// it so it aborts and the tool-free fallback still answers.
			await vi.advanceTimersByTimeAsync(200);
			// Settled inside the advanced fake time, so the retry stayed bounded.
			expect(settled).toBe(true);
			await expect(pending).resolves.toMatchObject({
				routeKind: "answer_in_home",
				recovery: "invalid_route_decision",
			});
			expect(model.doGenerateCalls).toHaveLength(2);
		} finally {
			vi.clearAllTimers();
			timeouts.mockRestore();
			vi.useRealTimers();
		}
	});
});

function jsonChunks(value: unknown, size = 8): string[] {
	const json = JSON.stringify(normalizeRouteDecisionCandidate(value));
	const chunks: string[] = [];
	for (let i = 0; i < json.length; i += size)
		chunks.push(json.slice(i, i + size));
	return chunks;
}

function routeStream(
	chunks: string[],
	timing?: { initialDelayInMs?: number; chunkDelayInMs?: number },
) {
	return simulateReadableStream({
		initialDelayInMs: timing?.initialDelayInMs ?? null,
		chunkDelayInMs: timing?.chunkDelayInMs ?? null,
		chunks: [
			{ type: "stream-start", warnings: [] },
			...(chunks.length > 0 ? [{ type: "text-start", id: "route" }] : []),
			...chunks.map((delta) => ({ type: "text-delta", id: "route", delta })),
			...(chunks.length > 0 ? [{ type: "text-end", id: "route" }] : []),
			{
				type: "finish",
				finishReason: { unified: "stop", raw: "stop" },
				usage: { inputTokens: { total: 10 }, outputTokens: { total: 20 } },
			},
		],
	});
}

const FALLBACK_DECISION: KernelRouteDecision = {
	routeKind: "answer_in_home",
	rationale: "fallback from the buffered route pass",
	risk: "low",
	confidence: 0.8,
	effortClass: "single_read",
	answer: "Fallback answer.",
	targetTediId: null,
	targetTediLabel: null,
	targetActivityId: null,
	plannedToolIds: [],
	toolIntent: null,
	workflowHint: null,
	clarifyingQuestion: null,
	evidenceExpectation: null,
};

describe("streamed route details", () => {
	it("streams rationale from nested action details", async () => {
		const wire = {
			routeKind: "ask_human",
			answer: null,
			confidence: 0.6,
			details: {
				rationale: "The target project is missing.",
				risk: "low",
				effortClass: null,
				targetTediId: null,
				targetTediLabel: null,
				targetActivityId: null,
				plannedToolIds: [],
				toolIntent: null,
				workflowHint: null,
				clarifyingQuestion: "Which project should I use?",
				evidenceExpectation: null,
			},
		};
		const rationale: string[] = [];
		const answerDelta = vi.fn();
		const result = await planKernelRoute({
			content: "Fix the project.",
			context: EMPTY_CONTEXT,
			model: new MockLanguageModelV3({
				doStream: async () => ({ stream: routeStream([JSON.stringify(wire)]) }),
			}),
			onAnswerDelta: answerDelta,
			onRationaleDelta: (delta) => rationale.push(delta),
		});
		expect(rationale.join("")).toBe(wire.details.rationale);
		expect(answerDelta).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			routeKind: "ask_human",
			clarifyingQuestion: wire.details.clarifyingQuestion,
		});
	});
});

/** Reject only when the SDK-forwarded abortSignal fires (never resolves). */
function blockUntilAbort(abortSignal: AbortSignal | undefined): Promise<never> {
	return new Promise<never>((_resolve, reject) => {
		const onAbort = () => reject(abortSignal?.reason ?? new Error("aborted"));
		if (abortSignal?.aborted) return onAbort();
		abortSignal?.addEventListener("abort", onAbort, { once: true });
	});
}

function stallingGenerateModel(): MockLanguageModelV3 {
	return new MockLanguageModelV3({
		doGenerate: ({ abortSignal }) => blockUntilAbort(abortSignal),
	});
}

function stalledStream(abortSignal: AbortSignal | undefined) {
	return new ReadableStream<never>({
		start(controller) {
			const onAbort = () =>
				controller.error(abortSignal?.reason ?? new Error("aborted"));
			if (abortSignal?.aborted) onAbort();
			else abortSignal?.addEventListener("abort", onAbort, { once: true });
		},
	});
}

/** Fail the wrapped promise if it does not settle within `ms` (proves no hang). */
async function settlesWithin<T>(
	p: Promise<T>,
	ms: number,
	label: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const guard = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(
			() =>
				reject(new Error(`${label} did not settle within ${ms}ms (wedged)`)),
			ms,
		);
	});
	try {
		return await Promise.race([p, guard]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

describe("planKernelRoute — stall guards (intermittent-wedge fix)", () => {
	it("non-streaming: a stalled buffered route pass settles to null at the flat bound (not a hang)", async () => {
		const result = await settlesWithin(
			planKernelRoute({
				content: "what's our status?",
				context: EMPTY_CONTEXT,
				model: stallingGenerateModel(),
				// No env / no onAnswerDelta → the buffered route path.
				generationTimeoutMs: 60,
			}).catch((error: unknown) => error),
			800,
			"stalled buffered route pass",
		);
		// Both bounded attempts exhausted; the turn owner schedules redrive.
		expect(result).toBeNull();
	});

	it("keeps a slow stream alive while chunks continue to arrive", async () => {
		const decision = { ...FALLBACK_DECISION, answer: "Hello world" };
		// The stream takes longer than the idle budget, but individual gaps do not.
		const slowModel = new MockLanguageModelV3({
			doStream: async () => ({
				stream: routeStream(jsonChunks(decision, 24), { chunkDelayInMs: 20 }),
			}),
		});
		const deltas: string[] = [];
		const result = await settlesWithin(
			planKernelRoute({
				content: "say hi",
				context: EMPTY_CONTEXT,
				model: slowModel,
				onAnswerDelta: (d) => deltas.push(d),
				streamIdleMs: 120,
			}),
			3_000,
			"slow-but-progressing stream",
		);
		// The stream completed normally — NOT idle-aborted.
		expect(result).not.toBeNull();
		expect(result?.answer).toBe("Hello world");
		expect(deltas.join("")).toBe("Hello world");
	});
});

describe("operator cancellation", () => {
	it("returns null without calling the model when already cancelled", async () => {
		const model = stallingGenerateModel();
		const controller = new AbortController();
		controller.abort();
		const result = await settlesWithin(
			planKernelRoute({
				content: "say hi",
				context: EMPTY_CONTEXT,
				model,
				abortSignal: controller.signal,
			}),
			200,
			"pre-aborted planKernelRoute",
		);
		expect(result).toBeNull();
		expect(model.doGenerateCalls.length).toBe(0);
	});

	it("cancels a buffered route without retrying or reporting a provider failure", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const controller = new AbortController();
		const model = new MockLanguageModelV3({
			doGenerate: ({ abortSignal }) => {
				controller.abort();
				return blockUntilAbort(abortSignal);
			},
		});
		try {
			const result = await settlesWithin(
				planKernelRoute({
					content: "what's our status?",
					context: EMPTY_CONTEXT,
					model,
					abortSignal: controller.signal,
				}),
				800,
				"operator-aborted buffered route pass",
			);
			expect(result).toBeNull();
			expect(model.doGenerateCalls).toHaveLength(1);
			expect(model.doStreamCalls).toHaveLength(0);
			expect(warn.mock.calls.flat()).toEqual([
				expect.objectContaining({ event: "operator_aborted_generation" }),
			]);
		} finally {
			warn.mockRestore();
		}
	});

	it("streaming: an operator abort mid-stream settles null and does NOT fall through to the buffered route pass", async () => {
		const model = new MockLanguageModelV3({
			doStream: async ({ abortSignal }) => ({
				stream: stalledStream(abortSignal),
			}),
		});
		const controller = new AbortController();
		const pending = settlesWithin(
			planKernelRoute({
				content: "say hi",
				context: EMPTY_CONTEXT,
				model,
				onAnswerDelta: () => {},
				abortSignal: controller.signal,
			}),
			800,
			"operator-aborted route stream",
		);
		await new Promise((r) => setTimeout(r, 10));
		controller.abort();
		const result = await pending;
		expect(result).toBeNull();
		// The decisive assertion: the buffered route pass was never invoked — an operator
		// abort must not fall through to a second (also-doomed-to-abort) pass.
		expect(model.doGenerateCalls.length).toBe(0);
	});
});

describe("configured route fallback", () => {
	it.each(["invalid", "timeout", "5xx", "rate limit"])(
		"uses the configured different model once after %s",
		async (failure) => {
			const answerModel = objectModel({
				...FALLBACK_DECISION,
				answer: "Recovered.",
			});
			const good = new MockLanguageModelV3({
				modelId: "configured-fallback",
				doGenerate: (options) => answerModel.doGenerate(options),
			});
			const invalid = objectModel({ routeKind: "invalid" });
			const primary = new MockLanguageModelV3({
				doGenerate: async (options) => {
					if (failure === "invalid") return invalid.doGenerate(options);
					if (failure === "timeout")
						throw new DOMException("Timed out", "TimeoutError");
					throw Object.assign(new Error("temporarily unavailable"), {
						statusCode: failure === "5xx" ? 503 : 429,
					});
				},
			});
			const retryModel = vi.fn(async () =>
				selected(good, "azure-openai/recovered"),
			);
			const attempts = vi.fn();
			const result = await runPlanKernelRoute({
				model: {
					...selected(primary),
					forOperation: () => ({ ...selected(primary), retryModel }),
				},
				context: EMPTY_CONTEXT,
				content: "Status",
				onRouteAttempts: attempts,
			});
			expect(result?.answer).toBe("Recovered.");
			expect(result?.modelRef).toBe("azure-openai/recovered");
			expect(retryModel).toHaveBeenCalledOnce();
			expect(primary.doGenerateCalls).toHaveLength(1);
			expect(good.doGenerateCalls).toHaveLength(1);
			expect(attempts).toHaveBeenCalledWith([
				expect.objectContaining({
					outcome:
						failure === "invalid"
							? "invalid"
							: failure === "timeout"
								? "timeout"
								: "unavailable",
				}),
				expect.objectContaining({
					model: "configured-fallback",
					outcome: "succeeded",
				}),
			]);
		},
	);
	it("keeps the successful fallback model for an empty route's answer pass", async () => {
		const route = objectModel({ ...FALLBACK_DECISION, answer: null });
		const fallback = new MockLanguageModelV3({
			modelId: "configured-fallback",
			doGenerate: (options) => route.doGenerate(options),
			doStream: async () => ({ stream: fallbackAnswerStream() }),
		});
		const primary = new MockLanguageModelV3({
			doGenerate: async () => {
				throw Object.assign(new Error("unavailable"), { statusCode: 503 });
			},
		});
		const result = await runPlanKernelRoute({
			model: {
				...selected(primary),
				forOperation: () => ({
					...selected(primary),
					retryModel: async () => selected(fallback, "azure-openai/recovered"),
				}),
			},
			context: EMPTY_CONTEXT,
			content: "Status",
		});
		expect(result?.answer).toBeTruthy();
		expect(fallback.doStreamCalls).toHaveLength(1);
		expect(result?.modelRef).toBe("azure-openai/recovered");
		expect(primary.doStreamCalls).toHaveLength(0);
	});
	it("propagates a billing denial without selecting a fallback", async () => {
		const denial = "Inference blocked by billing policy: entitlement_inactive";
		const model = new MockLanguageModelV3({
			doGenerate: async () => {
				throw new Error(denial);
			},
		});
		const retryModel = vi.fn();
		await expect(
			runPlanKernelRoute({
				model: {
					...selected(model),
					forOperation: () => ({ ...selected(model), retryModel }),
				},
				context: EMPTY_CONTEXT,
				content: "Status",
			}),
		).rejects.toThrow(denial);
		expect(retryModel).not.toHaveBeenCalled();
	});
});

describe("Auto Router Home answer", () => {
	function autoModel(
		decision: KernelRouteDecision,
		answerStream: ReadableStream,
		routeChunks: string[] = jsonChunks(decision),
	) {
		return new MockLanguageModelV3({
			modelId: "cloudflare/auto",
			doStream: async (call) => {
				if (call.responseFormat?.type === "json") {
					return { stream: routeStream(routeChunks) };
				}
				expect(call.tools?.length ?? 0).toBe(0);
				return { stream: answerStream };
			},
		});
	}
	const finish = {
		type: "finish",
		finishReason: { unified: "stop", raw: "stop" },
		usage: {
			inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
			outputTokens: { total: 2, text: 2, reasoning: 0 },
		},
	};
	function textStream(...deltas: string[]) {
		return simulateReadableStream({
			initialDelayInMs: null,
			chunkDelayInMs: null,
			chunks: [
				{ type: "stream-start", warnings: [] },
				{ type: "text-start", id: "0" },
				...deltas.map((delta) => ({ type: "text-delta", id: "0", delta })),
				{ type: "text-end", id: "0" },
				finish,
			],
		});
	}
	it("validates a prose-wrapped streamed route without another inference pass", async () => {
		const decision = { ...FALLBACK_DECISION, answer: "Ready for Orion." };
		const model = autoModel(decision, textStream("never"), [
			"Here is the route:\n",
			...jsonChunks(decision),
			"\nFinished.",
		]);
		const deltas: string[] = [];
		const result = await planKernelRoute({
			model,
			context: EMPTY_CONTEXT,
			content: "Status for Orion",
			onAnswerDelta: (delta) => deltas.push(delta),
		});
		expect(result?.answer).toBe("Ready for Orion.");
		expect(model.doStreamCalls).toHaveLength(1);
		expect(model.doGenerateCalls).toHaveLength(0);
		expect(deltas.join("")).toBe("Ready for Orion.");
		expect(result?.usage).toMatchObject({ inputTokens: 10, outputTokens: 20 });
	});

	it("re-asks Auto with the same compact streamed protocol and never buffers recovery", async () => {
		const wire = {
			routeKind: "answer_in_home",
			answer: "Recovered.",
			confidence: 0.9,
			details: null,
		};
		const model = new MockLanguageModelV3({
			modelId: "cloudflare/auto",
			doGenerate: async () => {
				throw new Error("Buffered structured output is unavailable");
			},
			doStream: async () => ({
				stream: textStream(
					model.doStreamCalls.length === 1
						? '{"routeKind":"invalid"}'
						: JSON.stringify(wire),
				),
			}),
		});
		const deltas: string[] = [];
		const result = await planKernelRoute({
			model,
			context: EMPTY_CONTEXT,
			content: "Status for Orion",
			env: { KERNEL_ROUTE_HEDGE_AFTER_MS: "0" },
			onAnswerDelta: (text) => deltas.push(text),
		});
		expect(result?.answer).toBe("Recovered.");
		expect(result?.modelRef).toBe("azure-openai/primary");
		expect(model.doGenerateCalls).toHaveLength(0);
		expect(model.doStreamCalls).toHaveLength(2);
		expect(model.doStreamCalls[1]?.responseFormat).toEqual(
			model.doStreamCalls[0]?.responseFormat,
		);
		expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain(
			"Put all action metadata inside details",
		);
		expect(deltas).toEqual(["Recovered."]);
	});

	it("answers in one pass: the route answer streams as it grows, no answer pass, one usage record", async () => {
		const answer = "Rain is water falling from clouds, condensed from vapour.";
		const model = autoModel(
			{ ...FALLBACK_DECISION, answer },
			textStream("never"),
		);
		const deltas: string[] = [];
		let settled = false;
		let firstDeltaBeforeSettle = false;
		const pending = planKernelRoute({
			model,
			context: EMPTY_CONTEXT,
			content: "Explain rain",
			onAnswerDelta: (d) => {
				if (deltas.length === 0) firstDeltaBeforeSettle = !settled;
				deltas.push(d);
			},
		});
		const result = await pending.finally(() => {
			settled = true;
		});
		expect(result).toMatchObject({
			routeKind: "answer_in_home",
			answer,
			risk: "low",
			plannedToolIds: [],
			toolIntent: null,
		});
		expect(deltas.join("")).toBe(answer);
		expect(deltas.length).toBeGreaterThan(1);
		expect(firstDeltaBeforeSettle).toBe(true);
		expect(model.doGenerateCalls).toHaveLength(0);
		expect(model.doStreamCalls).toHaveLength(1);
		expect(result?.usage).toMatchObject({ inputTokens: 10, outputTokens: 20 });
	});
	it("holds answer text until routeKind is known, then flushes it as one suffix", async () => {
		// The observed Auto Router order: answer first, routeKind after it.
		const answer = "Rain is water falling from clouds.";
		const { routeKind, ...rest } = { ...FALLBACK_DECISION, answer };
		const model = autoModel(
			{ ...FALLBACK_DECISION, answer },
			textStream("never"),
			jsonChunks({ answer, ...rest, routeKind }),
		);
		const deltas: string[] = [];
		const result = await planKernelRoute({
			model,
			context: EMPTY_CONTEXT,
			content: "Explain rain",
			onAnswerDelta: (d) => deltas.push(d),
		});
		expect(result?.answer).toBe(answer);
		expect(deltas[0]).toBe(answer);
		expect(deltas.join("")).toBe(answer);
		expect(model.doStreamCalls).toHaveLength(1);
	});
	it("never streams a delegation's preview text, whichever field the model writes first", async () => {
		const decision: KernelRouteDecision = {
			...FALLBACK_DECISION,
			answer: "I'll ask the GitHub tedi to fetch them.",
			routeKind: "delegate_tedi",
			targetTediId: "tedi-1",
			targetTediLabel: "CTO",
			risk: "medium",
		};
		const model = autoModel(
			decision,
			new ReadableStream(),
			jsonChunks({ answer: decision.answer, ...decision }),
		);
		const delta = vi.fn();
		const result = await planKernelRoute({
			model,
			context: EMPTY_CONTEXT,
			content: "give me recent commits",
			onAnswerDelta: delta,
		});
		expect(result?.routeKind).toBe("delegate_tedi");
		expect(delta).not.toHaveBeenCalled();
		expect(model.doStreamCalls).toHaveLength(1);
	});
	it("re-asks an empty Auto route stream once before answering", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const model = new MockLanguageModelV3({
				modelId: "cloudflare/auto",
				doStream: async () => ({
					stream: routeStream(
						model.doStreamCalls.length === 1
							? []
							: jsonChunks({
									...FALLBACK_DECISION,
									answer: "Rain is water falling from clouds.",
								}),
					),
				}),
			});
			const deltas: string[] = [];
			const result = await planKernelRoute({
				model,
				context: EMPTY_CONTEXT,
				content: "Explain rain",
				onAnswerDelta: (d) => deltas.push(d),
			});
			expect(result?.answer).toBe("Rain is water falling from clouds.");
			expect(deltas).toEqual(["Rain is water falling from clouds."]);
			expect(model.doStreamCalls).toHaveLength(2);
			expect(model.doGenerateCalls).toHaveLength(0);
			expect(warn).toHaveBeenCalledWith(
				expect.objectContaining({
					event: "route_decision_retry",
					outcome: "succeeded",
				}),
			);
		} finally {
			warn.mockRestore();
		}
	});
	it("a fixed model retries an empty decision only once", async () => {
		const model = new MockLanguageModelV3({
			modelId: "gpt-5",
			doStream: async () => ({ stream: routeStream([]) }),
			doGenerate: async () => {
				throw new Error("must not run");
			},
		});
		await expect(
			planKernelRoute({
				model,
				context: EMPTY_CONTEXT,
				content: "Explain rain",
				onAnswerDelta: () => {},
			}),
		).rejects.toThrow();
		expect(model.doGenerateCalls).toHaveLength(1);
	});
	it("streams a tool-free answer only when the route answer is empty, summing both usage records", async () => {
		const model = autoModel(
			{ ...FALLBACK_DECISION, answer: "   " },
			textStream("Early", " answer"),
		);
		const deltas: string[] = [];
		const result = await planKernelRoute({
			model,
			context: EMPTY_CONTEXT,
			content: "Explain rain",
			onAnswerDelta: (d) => deltas.push(d),
		});
		expect(result?.answer).toBe("Early answer");
		expect(deltas).toEqual(["Early", " answer"]);
		expect(model.doStreamCalls).toHaveLength(2);
		expect(model.doGenerateCalls).toHaveLength(0);
		expect(result?.usage).toMatchObject({ inputTokens: 15, outputTokens: 22 });
	});
	it("does not start an answer pass for an action route", async () => {
		const model = autoModel(
			{
				...FALLBACK_DECISION,
				routeKind: "propose_tool_write",
				answer: null,
				risk: "medium",
			},
			new ReadableStream(),
		);
		const delta = vi.fn();
		const result = await planKernelRoute({
			model,
			context: EMPTY_CONTEXT,
			content: "Create a document",
			onAnswerDelta: delta,
		});
		expect(result?.routeKind).toBe("propose_tool_write");
		expect(model.doStreamCalls).toHaveLength(1);
		expect(delta).not.toHaveBeenCalled();
	});
	it("rejects a failed partial answer stream without falling back to the empty route answer", async () => {
		const stream = simulateReadableStream({
			initialDelayInMs: null,
			chunkDelayInMs: null,
			chunks: [
				{ type: "stream-start", warnings: [] },
				{ type: "text-start", id: "0" },
				{ type: "text-delta", id: "0", delta: "Partial" },
				{ type: "error", error: new Error("provider failed") },
			],
		});
		const model = autoModel({ ...FALLBACK_DECISION, answer: "" }, stream);
		const delta = vi.fn();
		await expect(
			planKernelRoute({
				model,
				context: EMPTY_CONTEXT,
				content: "Explain rain",
				onAnswerDelta: delta,
			}),
		).rejects.toThrow("provider failed");
		expect(delta).toHaveBeenCalledWith("Partial");
		expect(model.doStreamCalls).toHaveLength(2);
		expect(model.doGenerateCalls).toHaveLength(0);
	});
	it("returns cancellation when aborted during the answer stream without another dispatch", async () => {
		const abort = new AbortController();
		const model = autoModel(
			{ ...FALLBACK_DECISION, answer: null },
			textStream("Partial"),
		);
		const result = await planKernelRoute({
			model,
			context: EMPTY_CONTEXT,
			content: "Explain rain",
			abortSignal: abort.signal,
			onAnswerDelta: () => abort.abort(),
		});
		expect(result).toBeNull();
		expect(model.doStreamCalls).toHaveLength(2);
		expect(model.doGenerateCalls).toHaveLength(0);
	});
});

describe("bounded route attempts", () => {
	it("aborts a stalled stream before buffering one retry and keeps both execution IDs", async () => {
		const primaryAttempts: SelectedKernelModel["attempts"] = [];
		const retryAttempts: SelectedKernelModel["attempts"] = [];
		const identity = {
			provider: "workers-ai",
			requestModel: "cloudflare/auto",
			gatewayAccountId: "acct",
			gatewayId: "gw",
			transportKind: "gateway-https",
			apiKind: "workers-ai-chat",
			providerResource: null,
			providerOrigin: null,
			deployment: null,
		} as const;
		const admission = { identity, occurredAt: "2026-10-08T00:00:00.000Z" };
		const primary = new MockLanguageModelV3({
			doStream: async ({ abortSignal }) => {
				primaryAttempts.push({ ...admission, executionId: "exec-1" });
				return { stream: stalledStream(abortSignal) };
			},
		});
		const retry = new MockLanguageModelV3({
			doGenerate: (options) => {
				expect(primary.doStreamCalls[0]?.abortSignal?.aborted).toBe(true);
				retryAttempts.push({ ...admission, executionId: "exec-2" });
				return objectModel(FALLBACK_DECISION).doGenerate(options);
			},
		});
		const deltas: string[] = [];
		const result = await settlesWithin(
			runPlanKernelRoute({
				content: "Status",
				context: EMPTY_CONTEXT,
				model: {
					...selected(primary),
					forOperation: () => ({
						...selected(primary),
						attempts: primaryAttempts,
						retryModel: async () => ({
							...selected(retry),
							attempts: retryAttempts,
						}),
					}),
				},
				env: { KERNEL_ROUTE_HEDGE_AFTER_MS: "40" },
				onAnswerDelta: (delta) => deltas.push(delta),
				streamIdleMs: 80,
			}),
			800,
			"retry after stream idle timeout",
		);
		expect(result?.answer).toBe(FALLBACK_DECISION.answer);
		expect(deltas.join("")).toBe(FALLBACK_DECISION.answer);
		expect(primary.doStreamCalls).toHaveLength(1);
		expect(primary.doGenerateCalls).toHaveLength(0);
		expect(retry.doStreamCalls).toHaveLength(0);
		expect(retry.doGenerateCalls).toHaveLength(1);
		expect(result?.usage.executionId).toBe("exec-2");
		expect(
			result?.usage.attempts.map(({ executionId }) => executionId),
		).toEqual(["exec-1", "exec-2"]);
	});

	it("lets a healthy primary finish without starting a duplicate request", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		try {
			const model = new MockLanguageModelV3({
				doStream: async () => ({
					stream: routeStream(jsonChunks(FALLBACK_DECISION), {
						initialDelayInMs: 60,
					}),
				}),
			});
			const pending = planKernelRoute({
				content: "Status",
				context: EMPTY_CONTEXT,
				model,
				env: { KERNEL_ROUTE_HEDGE_AFTER_MS: "40" },
				onAnswerDelta: () => {},
				streamIdleMs: 80,
			});
			await vi.advanceTimersByTimeAsync(60);
			expect((await pending)?.answer).toBe(FALLBACK_DECISION.answer);
			expect(model.doStreamCalls).toHaveLength(1);
			expect(model.doGenerateCalls).toHaveLength(0);
		} finally {
			vi.clearAllTimers();
			vi.useRealTimers();
		}
	});

	it("propagates an unclassified stream error without starting another request", async () => {
		const model = new MockLanguageModelV3({
			doStream: async () => ({
				stream: simulateReadableStream({
					initialDelayInMs: null,
					chunkDelayInMs: null,
					chunks: [
						{ type: "stream-start", warnings: [] },
						{ type: "error", error: new Error("primary boom") },
						{
							type: "finish",
							finishReason: { unified: "error", raw: "error" },
							usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } },
						},
					],
				}),
			}),
		});
		await expect(
			planKernelRoute({
				content: "Status",
				context: EMPTY_CONTEXT,
				model,
				onAnswerDelta: () => {},
			}),
		).rejects.toThrow("primary boom");
		expect(model.doStreamCalls).toHaveLength(1);
		expect(model.doGenerateCalls).toHaveLength(0);
	});
});
