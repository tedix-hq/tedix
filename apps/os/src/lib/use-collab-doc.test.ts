import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type {
	CollabDocCanonical,
	UseCollabDocInput,
	UseCollabDocResult,
} from "./collab-doc-types";
import { useCollabDoc } from "./use-collab-doc";
import {
	COLLAB_DOC_PATH,
	type CollabCanonicalStamp,
	type CollabClientFrame,
	type CollabServerFrame,
	encodeFrame,
	parseClientFrame,
} from "@/collab/protocol";
import type { CollabVerifiedIdentity } from "@/collab/presence";
import { MAX_FILE_TEXT_LENGTH } from "@/collab/ot/code-change-validation";

const identity: CollabVerifiedIdentity = {
	displayName: "Grace",
	key: "opaque-grace",
	kind: "human",
	role: "member",
	verified: true,
};

const sockets: FakeWebSocket[] = [];
let unmount: (() => void) | undefined;
type Row = Extract<CollabServerFrame, { t: "row" }>["row"];
type CanonicalResult = Extract<CollabServerFrame, { t: "canonicalResult" }>;

class FakeWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSED = 3;
	readyState = FakeWebSocket.CONNECTING;
	sent: CollabClientFrame[] = [];
	#listeners = new Map<string, Set<(event: unknown) => void>>();

	constructor() {
		sockets.push(this);
	}

	addEventListener(name: string, listener: (event: unknown) => void) {
		const set = this.#listeners.get(name) ?? new Set();
		set.add(listener);
		this.#listeners.set(name, set);
	}

	send(data: string) {
		const frame = parseClientFrame(data);
		if (!frame) throw new Error(`unparseable client frame: ${data}`);
		this.sent.push(frame);
	}

	close() {
		this.readyState = FakeWebSocket.CLOSED;
	}

	async open() {
		if (this.readyState !== FakeWebSocket.CONNECTING)
			throw new Error("expected a new socket");
		await act(async () => {
			this.readyState = FakeWebSocket.OPEN;
			this.#emit("open", {});
		});
	}

	async deliver(frame: CollabServerFrame) {
		await act(async () => {
			this.#emit("message", { data: encodeFrame(frame) });
		});
	}

	drop(code = 1006) {
		this.close();
		this.#emit("close", { code });
	}

	request<T extends CollabClientFrame["t"]>(type: T) {
		const request = this.sent.findLast(
			(frame): frame is Extract<CollabClientFrame, { t: T }> =>
				frame.t === type,
		);
		if (!request) throw new Error(`no ${type} request sent`);
		return request;
	}

	#emit(name: string, event: unknown) {
		for (const listener of this.#listeners.get(name) ?? []) listener(event);
	}
}

function lastSocket(): FakeWebSocket {
	const socket = sockets.at(-1);
	if (!socket) throw new Error("no socket opened");
	return socket;
}

function renderCollabDoc(input: UseCollabDocInput) {
	const root = createRoot(document.createElement("div"));
	unmount = () => act(() => root.unmount());
	let current: UseCollabDocResult;
	function Harness(props: { input: UseCollabDocInput }) {
		current = useCollabDoc(props.input);
		return null;
	}
	const render = (nextInput: UseCollabDocInput) => {
		act(() => {
			root.render(createElement(Harness, { input: nextInput }));
		});
	};
	render(input);
	return {
		get room() {
			return current;
		},
		rerender: render,
	};
}

function stamp(revision: number): CollabCanonicalStamp {
	return { revision, revisionId: `rev-${revision}` };
}

function input(
	content: string | Record<string, string>,
	revision = 1,
): UseCollabDocInput {
	const canonical: CollabDocCanonical =
		typeof content === "string"
			? { text: content, ...stamp(revision) }
			: { text: "", files: content, ...stamp(revision) };
	return {
		workspaceId: "ws-1",
		docKey:
			typeof content === "string" ? "output:7" : "app-draft:app:proposal:base",
		enabled: true,
		canonical,
	};
}

async function handshake(
	socket: FakeWebSocket,
	content: string | Record<string, string>,
	revision = 1,
) {
	await socket.open();
	const request = socket.request("base");
	await socket.deliver({
		t: "base",
		id: request.id,
		generation: 0,
		revision: 0,
		files:
			typeof content === "string"
				? [[COLLAB_DOC_PATH, content]]
				: Object.entries(content),
		canonical: stamp(revision),
	});
	return request;
}

function row(revision: number, change: Row["change"]): Row {
	return { generation: 0, revision, timestampMs: 1, author: identity, change };
}

function insert(at: number, text: string): Row["change"] {
	return [[COLLAB_DOC_PATH, { edit: [at, [0, text]] }]];
}

async function typeCharacter(
	room: UseCollabDocResult,
	at: number,
	text: string,
	after: string,
) {
	await act(async () => {
		room.session!.applyLocal(insert(at, text), COLLAB_DOC_PATH, after);
	});
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
	unmount?.();
	unmount = undefined;
	vi.useRealTimers();
	vi.unstubAllGlobals();
	sockets.length = 0;
});

describe("useCollabDoc", () => {
	it("connects again when the room stops answering, and says when it is full", async () => {
		vi.useFakeTimers();
		const rendered = renderCollabDoc(input("five"));
		await handshake(lastSocket(), "five");
		expect(rendered.room.status).toBe("connected");
		await act(async () => vi.advanceTimersByTimeAsync(26_000));
		expect(sockets).toHaveLength(2);
		expect(rendered.room.status).toBe("connecting");
		await lastSocket().open();
		act(() => lastSocket().drop(1013));
		expect(rendered.room.full).toBe(true);
		await act(async () => vi.advanceTimersByTimeAsync(1_100));
		await handshake(lastSocket(), "five");
		expect(rendered.room.full).toBe(false);
	});

	it("opens no room for a saved version longer than a room can hold", () => {
		const large = "x".repeat(MAX_FILE_TEXT_LENGTH + 1);
		const rendered = renderCollabDoc(input(large));
		expect(sockets).toHaveLength(0);
		expect(rendered.room.tooLarge).toBe(true);
		rendered.rerender(input("hello", 2));
		expect(sockets).toHaveLength(1);
	});

	it("rebases pending edits and preserves typing through a commit", async () => {
		const rendered = renderCollabDoc(input("five", 5));
		const socket = lastSocket();
		await handshake(socket, "five", 5);
		const ack = async (revision: number, at: number, text: string) => {
			await socket.deliver({
				t: "row",
				row: {
					...row(revision, insert(at, text)),
					submission: socket.request("submit").submission,
				},
			});
		};

		await typeCharacter(rendered.room, 4, "x", "fivex");
		await typeCharacter(rendered.room, 5, "y", "fivexy");
		expect(rendered.room.unacknowledged).toBe(true);
		expect(rendered.room.commitBasis()).toBeNull();

		// A peer's prefix shifts both the in-flight and queued local edits.
		await socket.deliver({
			t: "row",
			row: row(1, [[COLLAB_DOC_PATH, { edit: [[0, ">"], 4] }]]),
		});
		expect(rendered.room.session!.text(COLLAB_DOC_PATH)).toBe(">fivexy");
		await ack(2, 5, "x");
		expect(socket.request("submit").submission.change).toEqual(insert(6, "y"));
		await ack(3, 6, "y");
		expect(rendered.room.unacknowledged).toBe(false);
		const basis = rendered.room.commitBasis();
		expect(basis).toEqual({
			text: ">fivexy",
			position: { generation: 0, revision: 3 },
		});

		await typeCharacter(rendered.room, 7, "z", ">fivexyz");
		act(() => rendered.room.groundCommit(basis!, 6, "rev-6"));
		const answer = (
			type: "ground" | "canonical",
			outcome: CanonicalResult["outcome"],
		) =>
			socket.deliver({
				t: "canonicalResult",
				id: socket.request(type).id,
				outcome,
				canonical: stamp(6),
			});
		await answer("ground", "repaired");

		rendered.rerender(input(">fivexy", 6));
		expect(socket.sent.some((frame) => frame.t === "canonical")).toBe(false);
		expect(rendered.room.recoveryRequired).toBe(false);
		expect(rendered.room.session!.text(COLLAB_DOC_PATH)).toBe(">fivexyz");

		// A save from outside the room can still require explicit recovery.
		rendered.rerender(input("a merge", 7));
		expect(socket.request("canonical").offer.revision).toBe(7);
		await answer("canonical", "edited");
		expect(rendered.room.recoveryRequired).toBe(true);
	});

	it("reports when an automatic reconnect discards unacknowledged typing", async () => {
		vi.useFakeTimers();
		const rendered = renderCollabDoc(input("five"));
		const first = lastSocket();
		await handshake(first, "five");
		await typeCharacter(rendered.room, 4, "x", "fivex");

		act(() => {
			first.drop();
			vi.advanceTimersByTime(1_000);
		});
		await handshake(lastSocket(), "five");
		expect(rendered.room.session!.text(COLLAB_DOC_PATH)).toBe("five");
		expect(rendered.room.discarded).toBe(1);
	});
});

describe("multi-file proposal rooms", () => {
	it("retains every unsynced code file for manual comparison after a reconnect", async () => {
		const files = { "client.js": "client", "server.js": "server" };
		const rendered = renderCollabDoc(input(files));
		const first = lastSocket();
		await handshake(first, files);
		const session = rendered.room.session!;
		await act(async () => {
			session.applyLocal(
				[
					["client.js", { set: "unsynced client" }],
					["server.js", { set: "unsynced server" }],
				],
				"client.js",
				"unsynced client",
			);
		});
		act(() => first.drop());
		act(() => rendered.room.retry());
		await handshake(lastSocket(), files);
		expect(rendered.room.session).toBe(session);
		expect(rendered.room.recoverableFiles).toEqual({
			"client.js": "unsynced client",
			"server.js": "unsynced server",
		});
		expect(rendered.room.commitBasis()).toBeNull();
		act(() => rendered.room.clearRecoverableFiles());
		expect(rendered.room.commitBasis()?.files).toEqual(Object.entries(files));
	});

	it("keeps retrying after opening the socket throws, and keeps unsynced code", async () => {
		vi.useFakeTimers();
		const files = { "client.js": "client" };
		const rendered = renderCollabDoc(input(files));
		await handshake(lastSocket(), files);
		await act(async () => {
			rendered.room.session!.applyLocal(
				[["client.js", { set: "unsynced" }]],
				"client.js",
				"unsynced",
			);
		});
		let attempts = 0;
		vi.stubGlobal(
			"WebSocket",
			class {
				constructor() {
					attempts++;
					throw new Error("synthetic open failure");
				}
			},
		);
		act(() => lastSocket().drop());
		await act(async () => vi.advanceTimersByTimeAsync(3_000));
		expect(attempts).toBe(2);
		expect(rendered.room.status).toBe("disconnected");
		vi.stubGlobal("WebSocket", FakeWebSocket);
		await act(async () => vi.advanceTimersByTimeAsync(4_000));
		await handshake(lastSocket(), files);
		expect(rendered.room.status).toBe("connected");
		expect(rendered.room.recoverableFiles).toEqual({ "client.js": "unsynced" });
	});

	it("seeds, receives and grounds the whole file map without narrowing it to one document", async () => {
		const files = {
			"manifest.json": "{}",
			"client.js": "client",
			"server.js": "server",
		};
		const rendered = renderCollabDoc(input(files, 4));
		const socket = lastSocket();
		const request = await handshake(socket, files, 4);
		expect(request.seed?.files).toEqual(Object.entries(files));
		await socket.deliver({
			t: "row",
			row: row(1, [
				["client.js", { set: "changed client" }],
				["server.js", { set: "changed server" }],
			]),
		});
		const basis = rendered.room.commitBasis()!;
		act(() => rendered.room.groundCommit(basis, 5, "rev-5"));
		expect(socket.request("ground").offer.files).toEqual([
			["manifest.json", "{}"],
			["client.js", "changed client"],
			["server.js", "changed server"],
		]);
	});
});
