import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	createWorkspaceChatClient,
	type SocketLike,
} from "./workspace-chat-client";
import { openChatDrafts } from "./chat-draft-storage";
import { readWorkspaceChatDraft } from "./workspace-chat-draft";
import {
	openWorkspaceChatEarly,
	takeWorkspaceChatClient,
} from "./workspace-chat-early";
import type {
	WorkspaceChatClientMessage,
	WorkspaceChatServerMessage,
} from "./workspace-chat-protocol";

class FakeSocket implements SocketLike {
	readyState = 0;
	sent: WorkspaceChatClientMessage[] = [];
	onopen: ((event: unknown) => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	send(data: string) {
		this.sent.push(JSON.parse(data) as WorkspaceChatClientMessage);
	}
	close() {
		this.readyState = 3;
	}
	open() {
		this.readyState = 1;
		this.onopen?.({});
	}
	receive(message: WorkspaceChatServerMessage) {
		this.onmessage?.({ data: JSON.stringify(message) });
	}
	drop() {
		this.readyState = 3;
		this.onclose?.({ code: 1006 });
	}
}

type Timer = { callback: () => void; at: number; id: number };

function harness(
	newId = () => "client-turn",
	conversationId: string | null = "c1",
) {
	const sockets: FakeSocket[] = [];
	let now = 1_000_000;
	let timers: Timer[] = [];
	let nextId = 1;
	const client = createWorkspaceChatClient({
		workspaceId: "ws-1",
		conversationId,
		origin: "http://localhost",
		createSocket: () => {
			const socket = new FakeSocket();
			sockets.push(socket);
			return socket;
		},
		setTimeoutFn: (callback, ms) => {
			const id = nextId++;
			timers.push({ callback, at: now + ms, id });
			return id;
		},
		clearTimeoutFn: (handle) => {
			timers = timers.filter((timer) => timer.id !== handle);
		},
		nowFn: () => now,
		randomFn: () => 0.5,
		newId,
		fetchFn: async () => ({
			ok: true,
			json: async () => ({ available: true }),
		}),
		scheduleFrame: (callback) => {
			timers.push({ callback, at: now + 16, id: nextId++ });
		},
	});
	const advance = (ms: number) => {
		const target = now + ms;
		for (;;) {
			const due = timers
				.filter((timer) => timer.at <= target)
				.sort((a, b) => a.at - b.at);
			if (due.length === 0) break;
			const next = due[0]!;
			timers = timers.filter((timer) => timer.id !== next.id);
			now = next.at;
			next.callback();
		}
		now = target;
	};
	const hello = (socket: FakeSocket, cursor = 0) =>
		socket.receive({
			type: "hello",
			waiting: [],
			cursor,
			serverTime: new Date(now).toISOString(),
			conversations: [],
		});
	return { client, sockets, advance, hello };
}

const delta = (
	seq: number,
	text: string,
): Extract<WorkspaceChatServerMessage, { type: "assistant.delta" }> => ({
	type: "assistant.delta",
	seq,
	at: "2026-11-07T12:00:00.000Z",
	conversationId: "c1",
	turnId: "t1",
	messageId: "m1",
	text,
});

describe("createWorkspaceChatClient", () => {
	it("holds a turn written during a drop and sends it once the object is back", () => {
		const { client, sockets, hello, advance } = harness();
		const first = sockets[0]!;
		first.open();
		hello(first);
		advance(6_000);
		first.drop();
		client.sendTurn({ text: "While away" });
		expect(client.getSnapshot().state.pendingSend?.text).toBe("While away");
		expect(client.getSnapshot().state.lastError?.code).toBe("not_connected");
		advance(0);
		const second = sockets[1]!;
		second.open();
		hello(second);
		expect(second.sent.at(-1)).toMatchObject({
			type: "send_turn",
			text: "While away",
		});
		// A hidden tab draws no frames: the last opening message must do.
		second.receive({ type: "caught_up", conversationId: "c1" });
		expect(client.getSnapshot()).toMatchObject({
			connection: { phase: "open" },
			catchingUp: false,
			state: { lastError: null },
		});
	});

	it("shows a reply that started again without the cut-off text, also when that text comes later", () => {
		const { client, sockets, hello, advance } = harness();
		const socket = sockets[0]!;
		socket.open();
		hello(socket);
		const reply = () => {
			advance(20);
			return client.getSnapshot().state.turns.at(-1)?.reply;
		};
		socket.receive(delta(3, "Once upon"));
		expect(reply()).toBe("Once upon");
		socket.receive({
			type: "reply.restarted",
			seq: 5,
			at: "2026-11-07T12:00:01.000Z",
			conversationId: "c1",
			turnId: "t1",
			afterSeq: 2,
		});
		socket.receive(delta(4, " a time"));
		socket.receive(delta(6, "A story."));
		expect(reply()).toBe("A story.");
	});

	it("resends the same turn id after a lost acceptance without losing its first prompt", () => {
		const { client, sockets, hello, advance } = harness(undefined, null);
		const first = sockets[0]!;
		first.open();
		first.receive({
			type: "hello",
			waiting: [],
			cursor: 0,
			serverTime: "2026-11-07T12:00:00.000Z",
			conversations: [],
			approvalMode: {
				conversationId: null,
				mode: "ask_every_time",
				highest: "auto",
			},
		});
		advance(16);
		expect(client.getSnapshot().state.approvalMode?.mode).toBe(
			"ask_every_time",
		);
		client.sendTurn({ text: "First prompt", initialApprovalMode: "read_only" });
		const original = first.sent.at(-1);
		expect(original).toMatchObject({
			type: "send_turn",
			conversationId: null,
			initialApprovalMode: "read_only",
		});
		first.receive({
			type: "turn.started",
			seq: 1,
			at: "2026-11-07T12:00:00.000Z",
			conversationId: "new",
			turnId: "client-turn",
			text: "First prompt",
			authorId: "person",
			authorKind: "person",
		});
		first.receive({
			...delta(2, "Reply"),
			conversationId: "new",
			turnId: "client-turn",
		});
		advance(6000);
		first.drop();
		advance(0);
		const second = sockets[1]!;
		second.open();
		hello(second, 2);
		expect(second.sent.at(-1)).toEqual(original);
		second.receive({
			type: "turn.accepted",
			clientTurnId: "client-turn",
			turnId: "client-turn",
			conversationId: "new",
		});
		expect(
			client.getSnapshot().state.turns.map((turn) => [turn.text, turn.reply]),
		).toEqual([["First prompt", "Reply"]]);
		advance(6000);
		second.drop();
		advance(0);
		const third = sockets[2]!;
		third.open();
		hello(third, 2);
		expect(
			third.sent.filter((message) => message.type === "send_turn"),
		).toEqual([]);
	});

	it("does not adopt or fail an older send after the person starts another draft", () => {
		let nextId = 0;
		const { client, sockets, hello } = harness(() => `client-${++nextId}`);
		const socket = sockets[0]!;
		socket.open();
		hello(socket);
		client.sendTurn({ text: "Older draft", newConversation: true });
		client.sendTurn({ text: "Selected draft", newConversation: true });
		socket.receive({
			type: "turn.accepted",
			clientTurnId: "client-1",
			turnId: "client-1",
			conversationId: "older",
		});
		socket.receive({
			type: "error",
			clientTurnId: "client-1",
			code: "old",
			message: "Older send failed",
		});
		expect(client.getConversationId()).toBeNull();
		expect(client.getSnapshot().state.pendingSend?.text).toBe("Selected draft");
		expect(client.getSnapshot().state.lastError).toBeNull();
		socket.receive({
			type: "turn.accepted",
			clientTurnId: "client-2",
			turnId: "client-2",
			conversationId: "selected",
		});
		expect(client.getConversationId()).toBe("selected");
	});
});

describe("a chat opened before its page", () => {
	it("shares the pointed open with the mounted chat and expires an unused hover", () => {
		vi.useFakeTimers();
		const sockets: (FakeSocket & { url: string })[] = [];
		vi.stubGlobal(
			"WebSocket",
			class extends FakeSocket {
				constructor(readonly url: string) {
					super();
					sockets.push(this);
				}
			},
		);
		vi.stubGlobal("window", { location: { origin: "http://localhost" } });
		try {
			openWorkspaceChatEarly("ws-1", "c1");
			vi.advanceTimersByTime(200);
			const list = takeWorkspaceChatClient({
				workspaceId: "ws-1",
				conversationId: null,
			});
			const chat = takeWorkspaceChatClient({
				workspaceId: "ws-1",
				conversationId: "c1",
			});
			try {
				const opening = sockets[0]!;
				opening.open();
				// The navigation's early-open callback can arrive after the pane mounts.
				openWorkspaceChatEarly("ws-1", "c1");
				expect(sockets.map(({ url }) => new URL(url).search)).toEqual([
					"?conversation=c1",
					"?conversation=",
				]);
				expect(opening.sent).toEqual([
					{ type: "subscribe", conversationId: "c1", cursor: null },
				]);
				vi.advanceTimersByTime(10_000);
				expect(opening.readyState).toBe(1);
			} finally {
				chat.close();
				list.close();
			}

			openWorkspaceChatEarly("ws-1", "c1");
			const unused = sockets[2]!;
			vi.advanceTimersByTime(9_999);
			expect(unused.readyState).toBe(0);
			vi.advanceTimersByTime(1);
			expect(unused.readyState).toBe(3);
		} finally {
			vi.runOnlyPendingTimers();
			vi.unstubAllGlobals();
			vi.useRealTimers();
		}
	});
});

describe("a message sent without a connection", () => {
	beforeEach(() => {
		localStorage.clear();
		sessionStorage.clear();
		openChatDrafts("person-1");
	});
	const sends = (sockets: FakeSocket[]) =>
		sockets.flatMap(({ sent }) => sent.filter((m) => m.type === "send_turn"));
	const accepted = {
		type: "turn.accepted",
		clientTurnId: "client-turn",
		turnId: "client-turn",
		conversationId: "c1",
	} as const;

	it("is sent under the same id by the next page after a closed tab, then forgotten", () => {
		harness().client.sendTurn({ text: "Before the tunnel" });

		const next = harness();
		expect(next.client.getSnapshot().state.pendingSend?.text).toBe(
			"Before the tunnel",
		);
		next.sockets[0]!.open();
		next.hello(next.sockets[0]!);
		expect(sends(next.sockets)).toMatchObject([
			{ clientTurnId: "client-turn", text: "Before the tunnel" },
		]);
		next.sockets[0]!.receive(accepted);

		const later = harness();
		later.sockets[0]!.open();
		later.hello(later.sockets[0]!);
		expect(sends(later.sockets)).toEqual([]);
	});

	it("still goes out when the person has left the chat", () => {
		const { client, sockets, hello } = harness();
		client.sendTurn({ text: "Then to another page" });
		client.close();
		const [socket] = sockets;
		socket!.open();
		hello(socket!);
		expect(sends(sockets)).toHaveLength(1);
		expect(socket!.readyState).toBe(1);
		socket!.receive(accepted);
		expect(socket!.readyState).toBe(3);
	});

	it("goes back into the message box instead when it is a day old", () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
		try {
			harness().client.sendTurn({ text: "Yesterday's question" });
			vi.setSystemTime(1_000_000 + 25 * 60 * 60 * 1000);
			const next = harness();
			next.sockets[0]!.open();
			next.hello(next.sockets[0]!);
			expect(sends(next.sockets)).toEqual([]);
			expect(readWorkspaceChatDraft("ws-1", "c1")).toBe("Yesterday's question");
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("a chat opened again", () => {
	it("shows what the tab kept, asks for what is new, and drops it when refused", () => {
		const { client, sockets, advance, hello } = harness();
		const socket = sockets[0]!;
		const replies = () => client.getSnapshot().state.turns.map((t) => t.reply);
		const caughtUp = (conversationId: string) =>
			socket.receive({ type: "caught_up", conversationId });
		const open = (conversationId: string) => {
			expect(client.selectConversation!(conversationId)).toBe(true);
			return socket.sent.at(-1);
		};
		socket.open();
		hello(socket, 7);
		socket.receive(delta(7, "First"));
		caughtUp("c1");

		expect(open("c2")).toMatchObject({ conversationId: "c2", cursor: null });
		expect(replies()).toEqual([]);
		hello(socket, 7);
		caughtUp("c2");

		expect(open("c1")).toMatchObject({ conversationId: "c1", cursor: 7 });
		expect(replies()).toEqual(["First"]);
		expect(client.getSnapshot()).toMatchObject({
			remembered: true,
			catchingUp: true,
		});
		hello(socket, 8);
		socket.receive(delta(8, " and more"));
		caughtUp("c1");
		advance(16);
		expect(replies()).toEqual(["First and more"]);
		expect(client.getSnapshot().remembered).toBe(false);

		open("c2");
		hello(socket, 8);
		caughtUp("c2");
		open("c1");
		// Access was withdrawn: the object closes instead of answering.
		socket.drop();
		expect(replies()).toEqual([]);
		client.close();
	});
});
