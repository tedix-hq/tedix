import { WidgetLifecycleEventSchema } from "@tedix/api-contract/schemas/codemode-widget-analytics-schemas";
import type { EnqueueHomeMessageOutput } from "@tedix/api-contract/schemas/kernel-runtime";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type {
	CapnConversationSnapshot,
	CapnConversationStub,
	CapnSessionStub,
} from "@/capnweb/contract";
import { osApi } from "@/lib/api";
import {
	type CapnOutcomeUnknownError,
	isOutcomeUnknown,
} from "@/lib/capn-socket";
import { createCapnChatMachine } from "./capn-chat-machine";
import { resetConversationResumeWatermarks } from "./conversation-stream";
import { armNativeTurn } from "./native-turn-milestones";
import { resetRealtimeConnections } from "./realtime-connection";
import { useCapnChat } from "./use-capn-chat";
import { useChatTransport } from "./use-chat-transport";

const CONVERSATION_ID = "home:main";

vi.mock("@/lib/api", () => ({
	osApi: {
		kernelRuntime: {
			uploadAttachment: vi.fn(),
			cancelRun: vi.fn(),
			respondApproval: vi.fn(),
		},
		analytics: { trackWidgetLifecycle: vi.fn(() => Promise.resolve()) },
	},
	osChatMutationApi: {
		kernelRuntime: { enqueueMessage: vi.fn(), respondApproval: vi.fn() },
	},
}));

/**
 * A double for a capnweb capability return, faithful in the two ways that
 * decide whether the pipelined call site is correct:
 *
 *  1. It is usable as a stub BEFORE it resolves, so `snapshot()` can be called
 *     on it without awaiting — the behavior the machine now depends on.
 *  2. `typeof` it is `"function"`, because capnweb's `RpcPromise` is a `Proxy`
 *     over a function. An `"object"`-only stub guard skips it, which is exactly
 *     the leak this double exists to catch. Do not "simplify" it to a plain
 *     `Promise.resolve(value)`: that passes an object guard and proves nothing.
 */
function pipelinedStub<T extends object>(value: T): Promise<T> & T {
	const settled = Promise.resolve(value);
	return new Proxy((() => {}) as unknown as Promise<T> & T, {
		get(_target, property) {
			if (
				property === "then" ||
				property === "catch" ||
				property === "finally"
			) {
				return (settled[property] as (...args: never[]) => unknown).bind(
					settled,
				);
			}
			const inner = (value as Record<PropertyKey, unknown>)[property];
			return typeof inner === "function" ? inner.bind(value) : inner;
		},
	});
}

function enqueueOutput(idempotencyKey: string): EnqueueHomeMessageOutput {
	return {
		idempotencyKey,
		conversationId: CONVERSATION_ID,
		status: "queued",
		run: {
			id: idempotencyKey,
			organizationId: "33333333-3333-4333-8333-333333333333",
			conversationId: CONVERSATION_ID,
			status: "queued",
			createdAt: "2026-08-15T10:00:00.000Z",
		} as EnqueueHomeMessageOutput["run"],
	};
}

function mockServer() {
	const brokenCallbacks: Array<(error: unknown) => void> = [];
	const conversation: CapnConversationStub = {
		snapshot: async (): Promise<CapnConversationSnapshot> => ({
			conversationId: CONVERSATION_ID,
			runId: null,
			events: [],
			cursor: null,
			stream: null,
		}),
		subscribe: async () => ({ [Symbol.dispose]: () => {} }),
		enqueue: vi.fn(
			async (_input: { content: string }, idempotencyKey: string) =>
				enqueueOutput(idempotencyKey),
		),
		steer: vi.fn() as unknown as CapnConversationStub["steer"],
		withdrawSteering:
			vi.fn() as unknown as CapnConversationStub["withdrawSteering"],
		cancel: vi.fn() as unknown as CapnConversationStub["cancel"],
		respondApproval: vi.fn(),
		[Symbol.dispose]: () => {},
	};

	const root: CapnSessionStub = {
		readAttention: async () => {
			throw new Error("unused in chat tests");
		},
		ping: async () => {},
		openConversation: () => pipelinedStub(conversation),
		onRpcBroken: (callback) => {
			brokenCallbacks.push(callback);
		},
		[Symbol.dispose]: () => {},
	};

	return {
		root,
		conversation,
		breakConnection: () => {
			for (const callback of brokenCallbacks)
				callback(new Error("socket died"));
		},
	};
}

/** Sequential connect factory: each (re)connect consumes the next server. */
function connectSequence(...servers: Array<ReturnType<typeof mockServer>>) {
	let index = 0;
	return async (): Promise<CapnSessionStub> => {
		const server = servers[index];
		index += 1;
		if (server === undefined) throw new Error("no more servers");
		return server.root;
	};
}

/** Drains the machine's await chain (connect → open → snapshot → subscribe). */
const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function renderHook<Result>(useHook: () => Result) {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const container = document.createElement("div");
	const root: Root = createRoot(container);
	const result = { current: null as Result | null };
	function Harness() {
		result.current = useHook();
		return null;
	}
	act(() => {
		root.render(createElement(Harness));
	});
	return {
		result,
		rerender: () =>
			act(() => {
				root.render(createElement(Harness));
			}),
		unmount: () => act(() => root.unmount()),
	};
}

// The connection manager and resume watermarks are process-wide.
afterEach(() => {
	resetRealtimeConnections();
	resetConversationResumeWatermarks();
});

it("surfaces an enqueue whose connection died mid-call as an explicit UNKNOWN outcome", async () => {
	const server = mockServer();
	let rejectEnqueue: (error: unknown) => void = () => {};
	server.conversation.enqueue = vi.fn(
		() =>
			new Promise<EnqueueHomeMessageOutput>((_resolve, reject) => {
				rejectEnqueue = reject;
			}),
	);
	const machine = createCapnChatMachine({
		conversationId: CONVERSATION_ID,
		connect: connectSequence(server, mockServer()),
		onFrame: () => {},
		setTimeoutFn: () => 0,
		clearTimeoutFn: () => {},
	});
	await flushAsync();
	const pending = machine.actions.enqueue({ content: "hi" }, "key-7");
	const settled = pending.catch((error: unknown) => error);
	server.breakConnection();
	rejectEnqueue(new Error("RPC session aborted"));
	const error = await settled;
	expect(isOutcomeUnknown(error)).toBe(true);
	expect((error as CapnOutcomeUnknownError).idempotencyKey).toBe("key-7");
	expect((error as CapnOutcomeUnknownError).message).toContain(
		"same idempotency key",
	);
	machine.close();
});

it("replays a gap found by the watchdog and reconnects from the recovered cursor", async () => {
	const first = mockServer();
	const second = mockServer();
	const anchor = { runId: "run-1", offset: 250 };
	const recovered = { ...anchor, offset: 251 };
	const event = {
		id: "missed-event",
		kind: "run.completed",
		createdAt: "2026-08-15T10:00:00.000Z",
	};
	const snapshot: CapnConversationSnapshot = {
		conversationId: CONVERSATION_ID,
		runId: anchor.runId,
		events: [],
		cursor: anchor,
		stream: null,
	};
	first.conversation.snapshot = vi
		.fn(first.conversation.snapshot)
		.mockResolvedValueOnce(snapshot)
		.mockResolvedValueOnce({
			...snapshot,
			cursor: recovered,
			events: [
				{
					conversationId: CONVERSATION_ID,
					runId: anchor.runId,
					offset: anchor.offset,
					nextOffset: recovered.offset,
					event,
				},
			],
		});
	second.conversation.snapshot = vi
		.fn(second.conversation.snapshot)
		.mockResolvedValue({ ...snapshot, cursor: recovered });

	let now = 0;
	const setLivenessTimerFn = vi.fn((_callback: () => void, _ms: number) => 0);
	const scheduleBackoff = vi.fn();
	const recordStreamStall = vi.fn();
	const machine = createCapnChatMachine({
		conversationId: CONVERSATION_ID,
		connect: connectSequence(first, second),
		resumeWatermarks: null,
		onFrame: () => {},
		setTimeoutFn: scheduleBackoff,
		setLivenessTimerFn,
		clearLivenessTimerFn: () => {},
		nowFn: () => now,
		recordStreamStall,
	});
	try {
		await flushAsync();
		const [probe, idleMs] = setLivenessTimerFn.mock.lastCall!;
		now += idleMs;
		probe();
		await flushAsync();
		expect(first.conversation.snapshot).toHaveBeenLastCalledWith(anchor);
		expect(second.conversation.snapshot).toHaveBeenCalledWith(recovered);
		expect(machine.getFrames().map((frame) => frame.event)).toEqual([event]);
		expect(recordStreamStall).toHaveBeenCalledOnce();
		expect(scheduleBackoff).not.toHaveBeenCalled();
	} finally {
		machine.close();
	}
});

it("hydrates the new conversation after ignoring the previous conversation's batch", () => {
	let conversationId = CONVERSATION_ID;
	let hydrate = [
		{
			id: "old-delta",
			kind: "message.delta",
			createdAt: "2026-08-15T10:00:00.000Z",
			conversationId,
			runId: "old-run",
			delta: "Old thread",
		},
	];
	const frames: Array<() => void> = [];
	const flushFrames = () =>
		act(() => frames.splice(0).forEach((flush) => flush()));
	const rendered = renderHook(() =>
		useCapnChat(conversationId, {
			enabled: false,
			metrics: null,
			hydrate,
			frameScheduler: (flush) => frames.push(flush),
		}),
	);
	const overlayTexts = () =>
		rendered.result.current?.overlays.map((overlay) => overlay.text);
	try {
		flushFrames();
		expect(overlayTexts()).toEqual(["Old thread"]);

		conversationId = "home:os:orion";
		rendered.rerender();
		flushFrames();
		expect(overlayTexts()).toEqual([]);

		hydrate = [
			{
				...hydrate[0]!,
				id: "new-delta",
				conversationId,
				runId: "new-run",
				delta: "New thread",
			},
		];
		rendered.rerender();
		flushFrames();
		expect(overlayTexts()).toEqual(["New thread"]);
	} finally {
		rendered.unmount();
	}
});

it("reports a long native turn with a duration accepted by the lifecycle contract", () => {
	const track = vi.mocked(osApi.analytics.trackWidgetLifecycle);
	track.mockClear();
	const rendered = renderHook(() =>
		useChatTransport(CONVERSATION_ID, {
			connect: connectSequence(mockServer()),
			metrics: null,
		}),
	);
	try {
		const runId = "long-native-run";
		armNativeTurn(runId, CONVERSATION_ID, Date.now() - 310_000);
		rendered.result.current!.recordRendered(runId);
		expect(
			WidgetLifecycleEventSchema.array().parse(track.mock.lastCall?.[0].events),
		).toEqual([
			{
				event: "client_turn_milestone",
				eventId: expect.any(String),
				surface: "native_os",
				milestone: "rendered",
				conversationId: CONVERSATION_ID,
				runId,
				traceId: runId,
				durationMs: 300_000,
			},
		]);
	} finally {
		rendered.unmount();
	}
});

it("sends to the newly selected capability before passive effects retire the old one", async () => {
	const previous = mockServer();
	const next = mockServer();
	previous.root.openConversation = (id) =>
		pipelinedStub(
			id === CONVERSATION_ID ? previous.conversation : next.conversation,
		);
	const connect = connectSequence(previous);
	let conversationId = CONVERSATION_ID;
	let sent: Promise<unknown> | undefined;
	const rendered = renderHook(() => {
		const transport = useChatTransport(conversationId, {
			connect,
			metrics: null,
		});
		useLayoutEffect(() => {
			if (conversationId === CONVERSATION_ID) return;
			sent = transport.actions.enqueueMessage({
				conversationId,
				content: "Orion planning",
				idempotencyKey: "orion-first-send",
			});
		}, [conversationId]);
		return transport;
	});
	await act(async () => {
		await flushAsync();
	});
	conversationId = "home:os:orion";
	rendered.rerender();
	await act(async () => {
		await flushAsync();
	});
	await sent;
	expect(previous.conversation.enqueue).not.toHaveBeenCalled();
	expect(next.conversation.enqueue).toHaveBeenCalledWith(
		{ content: "Orion planning" },
		"orion-first-send",
	);
	rendered.unmount();
});
