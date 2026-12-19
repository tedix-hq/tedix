import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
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

/**
 * A WebSocket the test drives from the server side. `send` records the client's
 * frames; `deliver` pushes one server frame back.
 */
class FakeWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	readyState = 0;
	closed = false;
	sent: CollabClientFrame[] = [];
	#listeners = new Map<string, Set<(event: unknown) => void>>();

	constructor(readonly url: string) {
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
		this.closed = true;
		this.readyState = FakeWebSocket.CLOSED;
	}

	open() {
		this.readyState = FakeWebSocket.OPEN;
		this.#emit("open", {});
	}

	deliver(frame: CollabServerFrame) {
		this.#emit("message", { data: encodeFrame(frame) });
	}

	drop() {
		this.readyState = FakeWebSocket.CLOSED;
		this.#emit("close", {});
	}

	requestsOf<T extends CollabClientFrame["t"]>(
		type: T,
	): Extract<CollabClientFrame, { t: T }>[] {
		return this.sent.filter(
			(frame): frame is Extract<CollabClientFrame, { t: T }> =>
				frame.t === type,
		);
	}

	#emit(name: string, event: unknown) {
		for (const listener of this.#listeners.get(name) ?? []) listener(event);
	}
}

(globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;

function lastSocket(): FakeWebSocket {
	const socket = sockets[sockets.length - 1];
	if (!socket) throw new Error("no socket opened");
	return socket;
}

function renderCollabDoc(input: UseCollabDocInput) {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const container = document.createElement("div");
	const root: Root = createRoot(container);
	const result = { current: null as UseCollabDocResult | null };
	function Harness(props: { input: UseCollabDocInput }) {
		result.current = useCollabDoc(props.input);
		return null;
	}
	const render = (nextInput: UseCollabDocInput) => {
		act(() => {
			root.render(createElement(Harness, { input: nextInput }));
		});
	};
	render(input);
	return {
		result,
		rerender: render,
		unmount: () => act(() => root.unmount()),
	};
}

/** Canonical truth as a surface loads it: the text and which revision it is. */
function canonicalDoc(text: string, revision = 1): CollabDocCanonical {
	return { text, revision, revisionId: `rev-${revision}` };
}

/** The input a surface passes once it has loaded canonical truth. */
function input(
	overrides: Partial<Extract<UseCollabDocInput, { workspaceId: string }>> = {},
): UseCollabDocInput {
	return {
		workspaceId: "ws-1",
		docKey: "output:7",
		enabled: true,
		canonical: canonicalDoc("hello"),
		...overrides,
	};
}

/**
 * Open the socket and complete the base handshake at `revision` with `text`,
 * answering with the grounding stamp the room reports — which canonical
 * revision that content is.
 */
async function handshake(
	socket: FakeWebSocket,
	text: string,
	revision = 0,
	canonical: CollabCanonicalStamp = { revision: 1, revisionId: "rev-1" },
): Promise<void> {
	await act(async () => {
		socket.open();
		await Promise.resolve();
	});
	const request = socket.requestsOf("base").at(-1);
	await act(async () => {
		socket.deliver({ t: "hello", peerId: 11 });
		socket.deliver({
			t: "base",
			id: request?.id ?? 1,
			generation: 0,
			revision,
			files: [[COLLAB_DOC_PATH, text]],
			canonical,
		});
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
	});
}

/** Answer the offer this client just sent with the room's decision. */
async function answerOffer(
	socket: FakeWebSocket,
	outcome: "adopted" | "repaired" | "current" | "edited",
	canonical: CollabCanonicalStamp,
): Promise<void> {
	const request = socket.requestsOf("canonical").at(-1);
	await act(async () => {
		socket.deliver({
			t: "canonicalResult",
			id: request?.id ?? 1,
			outcome,
			canonical,
		});
		await Promise.resolve();
		await Promise.resolve();
	});
}

/**
 * One keystroke, applied exactly the way the editor applies one: the change plus
 * the text the editor's own buffer now holds.
 */
async function typeCharacter(
	rendered: { result: { current: UseCollabDocResult | null } },
	at: number,
	text: string,
	after: string,
): Promise<void> {
	await act(async () => {
		rendered.result.current?.session?.applyLocal(
			[[COLLAB_DOC_PATH, { edit: [at, [0, text]] }]],
			COLLAB_DOC_PATH,
			after,
		);
		await Promise.resolve();
		await Promise.resolve();
	});
}

afterEach(() => {
	sockets.length = 0;
});

describe("useCollabDoc", () => {
	it("opens no room for a saved version longer than a room can hold", () => {
		const large = "x".repeat(MAX_FILE_TEXT_LENGTH + 1);
		const rendered = renderCollabDoc(input({ canonical: canonicalDoc(large) }));
		expect(sockets).toHaveLength(0);
		expect(rendered.result.current?.tooLarge).toBe(true);
		expect(rendered.result.current?.status).toBe("disconnected");
		rendered.rerender(input({ canonical: canonicalDoc("hello", 2) }));
		expect(sockets).toHaveLength(1);
		expect(rendered.result.current?.tooLarge).toBe(false);
		rendered.unmount();
	});

	it("never wedges a room that typed through its own commit, and loses none of it", async () => {
		const rendered = renderCollabDoc(
			input({ canonical: canonicalDoc("five", 5) }),
		);
		const socket = lastSocket();
		await handshake(socket, "five", 0, { revision: 5, revisionId: "rev-5" });
		const session = rendered.result.current?.session;

		/** One keystroke, applied the way the editor applies one. */
		const type = async (at: number, text: string, after: string) => {
			await act(async () => {
				session?.applyLocal(
					[[COLLAB_DOC_PATH, { edit: [at, [0, text]] }]],
					COLLAB_DOC_PATH,
					after,
				);
				await Promise.resolve();
				await Promise.resolve();
			});
		};
		/** The room agrees to the submission that is out, exactly as the authority echoes it. */
		const ack = async (revision: number, at: number, text: string) => {
			const submitted = socket.requestsOf("submit").at(-1);
			await act(async () => {
				socket.deliver({
					t: "row",
					row: {
						generation: 0,
						revision,
						timestampMs: 1,
						author: identity,
						change: [[COLLAB_DOC_PATH, { edit: [at, [0, text]] }]],
						submission: {
							clientId: submitted?.submission.clientId ?? "",
							seq: submitted?.submission.seq ?? 1,
						},
					},
				});
				await Promise.resolve();
				await Promise.resolve();
			});
		};

		// The user keeps typing. While anything is unacknowledged there is no stream position that
		// describes the text on screen, so there is no basis -- and the surface must not commit.
		await type(4, "x", "fivex");
		expect(rendered.result.current?.unacknowledged).toBe(true);
		expect(rendered.result.current?.commitBasis()).toBeNull();
		await type(5, "y", "fivexy");
		expect(rendered.result.current?.unacknowledged).toBe(true);
		expect(rendered.result.current?.commitBasis()).toBeNull();

		// And it clears, which is why waiting is not a LIVELOCK. Submissions compose: "x" was out,
		// "y" rode the next one, and two acknowledgements settle everything typed so far however
		// many keystrokes went into them.
		await ack(1, 4, "x");
		await ack(2, 5, "y");
		expect(rendered.result.current?.unacknowledged).toBe(false);
		const basis = rendered.result.current?.commitBasis();
		expect(basis).toEqual({
			text: "fivexy",
			position: { generation: 0, revision: 2 },
		});

		// The commit goes out on that basis, and the user types through the round trip.
		await type(6, "z", "fivexyz");
		await act(async () => {
			rendered.result.current?.groundCommit(basis!, 6, "rev-6");
			await Promise.resolve();
		});
		await act(async () => {
			socket.deliver({
				t: "canonicalResult",
				id: socket.requestsOf("ground").at(-1)?.id ?? 1,
				outcome: "repaired",
				canonical: { revision: 6, revisionId: "rev-6" },
			});
			await Promise.resolve();
			await Promise.resolve();
		});

		// The surface's query refetches revision 6 -- the revision this room just wrote.
		await act(async () => {
			rendered.rerender(input({ canonical: canonicalDoc("fivexy", 6) }));
			await Promise.resolve();
		});

		// No wedge. Nothing was offered as an adoption, so nothing was refused, so the user is not
		// staring at a destructive Replace as the only way out...
		expect(socket.requestsOf("canonical")).toEqual([]);
		expect(rendered.result.current?.recoveryRequired).toBe(false);
		// ...and the keystroke that rode through the commit is still in the document.
		expect(rendered.result.current?.session?.text(COLLAB_DOC_PATH)).toBe(
			"fivexyz",
		);

		// The out-of-band protection is untouched, and it is the entire point of this record: a
		// revision 7 nobody in this room committed -- a proposal merge, a tedi edit, the API --
		// still goes out as an ordinary offer, is still refused, and still demands the user's
		// explicit recovery.
		await act(async () => {
			rendered.rerender(input({ canonical: canonicalDoc("a merge", 7) }));
			await Promise.resolve();
		});
		expect(socket.requestsOf("canonical").at(-1)?.offer.revision).toBe(7);
		await answerOffer(socket, "edited", { revision: 6, revisionId: "rev-6" });
		expect(rendered.result.current?.recoveryRequired).toBe(true);
		rendered.unmount();
	});

	it("says so when a reconnect discarded unacknowledged edits", async () => {
		vi.useFakeTimers();
		try {
			const rendered = renderCollabDoc(
				input({ canonical: canonicalDoc("five", 5) }),
			);
			const first = lastSocket();
			await handshake(first, "five", 0, { revision: 5, revisionId: "rev-5" });

			await typeCharacter(rendered, 4, "x", "fivex");
			expect(rendered.result.current?.session?.text(COLLAB_DOC_PATH)).toBe(
				"fivex",
			);

			await act(async () => {
				first.drop();
				vi.advanceTimersByTime(1_000);
			});
			await handshake(lastSocket(), "five", 0, {
				revision: 5,
				revisionId: "rev-5",
			});

			// The character is gone. There is no offline log: the buffers died with the
			// client and the replacement rebuilt from the room's base. The user must be
			// told — a keystroke that silently never existed is the worst outcome this
			// module can produce, and `unacknowledged` clearing on its own would
			// otherwise read as "saved".
			expect(rendered.result.current?.session?.text(COLLAB_DOC_PATH)).toBe(
				"five",
			);
			expect(rendered.result.current?.discarded).toBe(1);
			rendered.unmount();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("multi-file proposal rooms", () => {
	it("retains every unsynced code file for manual comparison after a reconnect", async () => {
		const files = { "client.js": "client", "server.js": "server" };
		const rendered = renderCollabDoc(
			input({
				canonical: { text: "", files, revision: 1, revisionId: "base" },
			}),
		);
		const answer = async (socket: FakeWebSocket) => {
			await act(async () => {
				socket.open();
				await Promise.resolve();
			});
			await act(async () => {
				socket.deliver({
					t: "base",
					id: socket.requestsOf("base").at(-1)!.id,
					generation: 0,
					revision: 0,
					files: Object.entries(files),
					canonical: { revision: 1, revisionId: "base" },
				});
				await Promise.resolve();
				await Promise.resolve();
				await Promise.resolve();
			});
		};
		await answer(lastSocket());
		const session = rendered.result.current!.session!;
		await act(async () => {
			session.applyLocal(
				[
					["client.js", { set: "unsynced client" }],
					["server.js", { set: "unsynced server" }],
				],
				"client.js",
				"unsynced client",
			);
			await Promise.resolve();
		});
		act(() => lastSocket().drop());
		expect(rendered.result.current!.recoverableFiles).toEqual({
			"client.js": "unsynced client",
			"server.js": "unsynced server",
		});
		act(() => rendered.result.current!.retry());
		await answer(lastSocket());
		expect(rendered.result.current!.session).toBe(session);
		expect(session.text("client.js")).toBe("client");
		expect(rendered.result.current!.recoverableFiles?.["server.js"]).toBe(
			"unsynced server",
		);
		expect(rendered.result.current!.commitBasis()).toBeNull();
		act(() => rendered.result.current!.clearRecoverableFiles());
		expect(rendered.result.current!.commitBasis()?.files).toEqual(
			Object.entries(files),
		);
		rendered.unmount();
	});

	it("seeds, receives and grounds the whole file map without narrowing it to one document", async () => {
		const files = {
			"manifest.json": "{}",
			"client.js": "client",
			"server.js": "server",
		};
		const rendered = renderCollabDoc(
			input({
				docKey: "app-draft:app:proposal:base",
				canonical: { text: "", files, revision: 4, revisionId: "base" },
			}),
		);
		const socket = lastSocket();
		await act(async () => {
			socket.open();
			await Promise.resolve();
		});
		expect(socket.requestsOf("base").at(-1)?.seed?.files).toEqual(
			Object.entries(files),
		);
		await act(async () => {
			socket.deliver({
				t: "base",
				id: socket.requestsOf("base").at(-1)!.id,
				generation: 0,
				revision: 0,
				files: Object.entries(files),
				canonical: { revision: 4, revisionId: "base" },
			});
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});
		const session = rendered.result.current!.session!;
		await act(async () => {
			socket.deliver({
				t: "row",
				row: {
					generation: 0,
					revision: 1,
					timestampMs: 1,
					author: identity,
					change: [
						["client.js", { set: "changed client" }],
						["server.js", { set: "changed server" }],
					],
				},
			});
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(session.text("client.js")).toBe("changed client");
		expect(session.text("server.js")).toBe("changed server");
		const basis = rendered.result.current!.commitBasis()!;
		expect(Object.fromEntries(basis.files!)).toEqual({
			...files,
			"client.js": "changed client",
			"server.js": "changed server",
		});
		await act(async () => {
			rendered.result.current!.groundCommit(basis, 5, "base");
		});
		expect(socket.requestsOf("ground").at(-1)?.offer.files).toEqual(
			basis.files,
		);
		rendered.unmount();
	});
});
