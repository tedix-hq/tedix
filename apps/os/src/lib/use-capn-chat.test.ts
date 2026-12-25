import { WidgetLifecycleEventSchema } from "@tedix/api-contract/schemas/codemode-widget-analytics-schemas";
import type { EnqueueHomeMessageOutput } from "@tedix/api-contract/schemas/kernel-runtime";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import type {
	CapnConversationStub,
	CapnEventFrame,
	CapnSessionStub,
	CapnStreamCursor,
} from "@/capnweb/contract";
import { osApi } from "@/lib/api";
import { CapnOutcomeUnknownError } from "@/lib/capn-socket";
import {
	createCapnChatMachine,
	type CapnChatMachineOptions,
} from "./capn-chat-machine";
import { resetConversationResumeWatermarks } from "./conversation-stream";
import { armNativeTurn } from "./native-turn-milestones";
import { resetRealtimeConnections } from "./realtime-conversation-manager";
import { useCapnChat } from "./use-capn-chat";
import { useChatTransport } from "./use-chat-transport";

const CONVERSATION_ID = "home:main";
const NEXT_CONVERSATION_ID = "home:os:orion";
const CREATED_AT = "2026-08-15T10:00:00.000Z";

vi.mock("@/lib/api", () => ({
	osApi: { analytics: { trackWidgetLifecycle: vi.fn(async () => {}) } },
	osChatMutationApi: {
		kernelRuntime: { enqueueMessage: vi.fn(), respondApproval: vi.fn() },
	},
}));

// Cap'n Web exposes capability methods on a callable thenable before it resolves.
function pipelinedStub<T extends object>(value: T): Promise<T> & T {
	const settled = Promise.resolve(value);
	return Object.assign(() => {}, value, {
		then: settled.then.bind(settled),
		catch: settled.catch.bind(settled),
		finally: settled.finally.bind(settled),
		[Symbol.toStringTag]: "Promise",
	});
}

function conversationSnapshot(
	conversationId: string,
	cursor: CapnStreamCursor | null = null,
	events: CapnEventFrame[] = [],
) {
	return {
		conversationId,
		runId: cursor?.runId ?? null,
		events,
		cursor,
		stream: null,
	};
}

function mockConversation(conversationId = CONVERSATION_ID) {
	return {
		snapshot: vi
			.fn<CapnConversationStub["snapshot"]>()
			.mockResolvedValue(conversationSnapshot(conversationId)),
		subscribe: async () => ({ [Symbol.dispose]: () => {} }),
		enqueue: vi.fn<CapnConversationStub["enqueue"]>(),
		steer: vi.fn(),
		withdrawSteering: vi.fn(),
		cancel: vi.fn(),
		respondApproval: vi.fn(),
		[Symbol.dispose]: () => {},
	} satisfies CapnConversationStub;
}

function mockSession(conversations: Record<string, CapnConversationStub>) {
	const brokenCallbacks: Array<(error: unknown) => void> = [];
	const root: CapnSessionStub = {
		readAttention: vi.fn(),
		ping: async () => {},
		openConversation(id) {
			const conversation = conversations[id];
			if (!conversation) throw new Error(`Unexpected conversation: ${id}`);
			return pipelinedStub(conversation);
		},
		onRpcBroken: (callback) => {
			brokenCallbacks.push(callback);
		},
		[Symbol.dispose]: () => {},
	};

	return {
		root,
		connect: async () => root,
		breakConnection: () => {
			for (const callback of brokenCallbacks)
				callback(new Error("socket died"));
		},
	};
}

function openMachine(
	options: Omit<CapnChatMachineOptions, "conversationId" | "onFrame">,
) {
	const machine = createCapnChatMachine({
		conversationId: CONVERSATION_ID,
		resumeWatermarks: null,
		onFrame: () => {},
		// These cases don't advance the reconnect backoff timer.
		setTimeoutFn: () => 0,
		clearTimeoutFn: () => {},
		...options,
	});
	onTestFinished(machine.close);
	return machine;
}

/** Drains the machine's await chain (connect → open → snapshot → subscribe). */
const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

let root: Root | undefined;

function renderHook<Result>(useHook: () => Result) {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const reactRoot = createRoot(document.createElement("div"));
	root = reactRoot;
	let result: Result;
	function Harness() {
		result = useHook();
		return null;
	}
	const rerender = () => act(() => reactRoot.render(createElement(Harness)));
	rerender();
	return {
		get current() {
			return result;
		},
		rerender,
	};
}

// The connection manager and resume watermarks are process-wide.
afterEach(() => {
	if (root) act(() => root?.unmount());
	root = undefined;
	vi.unstubAllGlobals();
	resetRealtimeConnections();
	resetConversationResumeWatermarks();
	vi.mocked(osApi.analytics.trackWidgetLifecycle).mockClear();
});

it("preserves the retry key when an in-flight send has an unknown outcome", async () => {
	const conversation = mockConversation();
	const reply = Promise.withResolvers<EnqueueHomeMessageOutput>();
	conversation.enqueue.mockReturnValueOnce(reply.promise);
	const server = mockSession({ [CONVERSATION_ID]: conversation });
	const machine = openMachine({ connect: server.connect });

	await flushAsync();
	const pending = machine.actions.enqueue({ content: "hi" }, "key-7");
	const settled = pending.catch((error: unknown) => error);
	expect(conversation.enqueue).toHaveBeenCalledOnce();
	server.breakConnection();
	reply.reject(new Error("RPC session aborted"));
	const error = await settled;
	expect(error).toBeInstanceOf(CapnOutcomeUnknownError);
	expect(error).toMatchObject({ idempotencyKey: "key-7" });
});

it("replays a gap found by the watchdog and reconnects from the recovered cursor", async () => {
	const first = mockConversation();
	const second = mockConversation();
	const anchor = { runId: "run-1", offset: 250 };
	const recovered = { ...anchor, offset: 251 };
	const missed: CapnEventFrame = {
		conversationId: CONVERSATION_ID,
		runId: anchor.runId,
		offset: anchor.offset,
		nextOffset: recovered.offset,
		event: { id: "missed-event", kind: "run.completed", createdAt: CREATED_AT },
	};
	first.snapshot
		.mockResolvedValueOnce(conversationSnapshot(CONVERSATION_ID, anchor))
		.mockResolvedValueOnce(
			conversationSnapshot(CONVERSATION_ID, recovered, [missed]),
		);
	second.snapshot.mockResolvedValue(
		conversationSnapshot(CONVERSATION_ID, recovered),
	);
	const connect = vi
		.fn<CapnChatMachineOptions["connect"]>()
		.mockResolvedValueOnce(mockSession({ [CONVERSATION_ID]: first }).root)
		.mockResolvedValueOnce(mockSession({ [CONVERSATION_ID]: second }).root);

	let now = 0;
	const setLivenessTimerFn = vi.fn((_callback: () => void, _ms: number) => 0);
	const machine = openMachine({
		connect,
		setLivenessTimerFn,
		clearLivenessTimerFn: () => {},
		nowFn: () => now,
	});
	await flushAsync();
	const [probe, idleMs] = setLivenessTimerFn.mock.lastCall!;
	now += idleMs;
	probe();
	await flushAsync();

	expect(first.snapshot).toHaveBeenLastCalledWith(anchor);
	expect(second.snapshot).toHaveBeenCalledWith(recovered);
	expect(machine.getFrames().map((frame) => frame.event)).toEqual([
		missed.event,
	]);
});

it("hydrates the new conversation after ignoring the previous conversation's batch", () => {
	let conversationId = CONVERSATION_ID;
	const oldDelta = {
		id: "old-delta",
		kind: "message.delta",
		createdAt: CREATED_AT,
		conversationId,
		runId: "old-run",
		delta: "Old thread",
	};
	let hydrate = [oldDelta];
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
		rendered.current.overlays.map((overlay) => overlay.text);
	flushFrames();
	expect(overlayTexts()).toEqual(["Old thread"]);

	conversationId = NEXT_CONVERSATION_ID;
	rendered.rerender();
	flushFrames();
	expect(overlayTexts()).toEqual([]);

	hydrate = [
		{
			...oldDelta,
			id: "new-delta",
			conversationId,
			runId: "new-run",
			delta: "New thread",
		},
	];
	rendered.rerender();
	flushFrames();
	expect(overlayTexts()).toEqual(["New thread"]);
});

it("reports a long native turn with a duration accepted by the lifecycle contract", () => {
	const track = vi.mocked(osApi.analytics.trackWidgetLifecycle);
	const rendered = renderHook(() =>
		useChatTransport(CONVERSATION_ID, { enabled: false, metrics: null }),
	);
	const runId = "long-native-run";
	armNativeTurn(runId, CONVERSATION_ID, Date.now() - 310_000);
	rendered.current.recordRendered(runId);

	const events = WidgetLifecycleEventSchema.array().parse(
		track.mock.lastCall?.[0].events,
	);
	expect(events).toMatchObject([
		{ event: "client_turn_milestone", milestone: "rendered", runId },
	]);
});

it("sends to the newly selected capability before passive effects retire the old one", async () => {
	const previous = mockConversation();
	const next = mockConversation(NEXT_CONVERSATION_ID);
	const { connect } = mockSession({
		[CONVERSATION_ID]: previous,
		[NEXT_CONVERSATION_ID]: next,
	});
	const key = "orion-first-send";
	next.enqueue.mockResolvedValue({
		idempotencyKey: key,
		conversationId: NEXT_CONVERSATION_ID,
		status: "queued",
		run: {
			id: key,
			organizationId: "test-org",
			conversationId: NEXT_CONVERSATION_ID,
			status: "queued",
			createdAt: CREATED_AT,
		},
	});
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
				idempotencyKey: key,
			});
		}, [conversationId]);
		return transport;
	});
	await act(flushAsync);
	conversationId = NEXT_CONVERSATION_ID;
	rendered.rerender();
	await act(flushAsync);
	await sent;
	expect(previous.enqueue).not.toHaveBeenCalled();
	expect(next.enqueue).toHaveBeenCalledExactlyOnceWith(
		{ content: "Orion planning" },
		key,
	);
});
