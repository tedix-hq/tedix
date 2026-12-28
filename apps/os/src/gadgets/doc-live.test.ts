// @vitest-environment node
import { describe, expect, it, vi } from "vite-plus/test";
import type { LiveNode } from "@tedix/api-contract/utils/live-document-types";
import { CollabRoom } from "@/collab/room";
import type { CollabRoomState, CollabSocket } from "@/collab/collab-access";
import {
	type CollabClientFrame,
	type CollabServerFrame,
	encodeFrame,
	parseServerFrame,
} from "@/collab/protocol";
import type { CollabVerifiedIdentity } from "@/collab/presence";
import { LiveDocSync } from "./doc-live";
import type { LiveTransport } from "./doc-live-transport";

const OUTPUT = "11111111-1111-4111-8111-111111111111";
const FOREIGN = "22222222-2222-4222-8222-222222222222";
const REVISION = 3;
const p = (text: string): LiveNode => ({
	type: "paragraph",
	content: text ? [{ type: "text", text }] : [],
});
const opened = [p("Intro"), p("The quick brown fox"), p("Closing")];
const textOf = (node: LiveNode) =>
	(node.content ?? []).map((part) => part.text).join("");
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

class Socket implements CollabSocket {
	attachment: unknown = null;
	frames: CollabServerFrame[] = [];
	listener?: (frame: CollabServerFrame) => void;
	send(data: ArrayBuffer | Uint8Array | string) {
		if (typeof data !== "string") return;
		const frame = parseServerFrame(data);
		if (!frame) return;
		this.frames.push(frame);
		if (this.listener) queueMicrotask(() => this.listener?.(frame));
	}
	close() {}
	serializeAttachment(value: unknown) {
		this.attachment = value;
	}
	deserializeAttachment() {
		return this.attachment;
	}
}

function setup(roles: Record<string, Record<string, string>> = {}) {
	const sockets: Socket[] = [];
	const values = new Map<string, unknown>();
	const storage: CollabRoomState["storage"] = {
		get: async <T>(key: string) => values.get(key) as T | undefined,
		list: async <T>({ prefix }: { prefix: string }) =>
			new Map([...values].filter(([key]) => key.startsWith(prefix))) as Map<
				string,
				T
			>,
		put: async (key, value) => void values.set(key, structuredClone(value)),
		delete: async (key) => void values.delete(key),
	};
	const state: CollabRoomState = {
		storage,
		acceptWebSocket: () => {},
		getWebSockets: () => sockets,
	};
	const env = {
		API_SERVICE: {
			fetch: async (input: Request | string, init?: RequestInit) => {
				const raw =
					input instanceof Request ? await input.text() : String(init?.body);
				const body = JSON.parse(raw) as {
					userIds: string[];
					outputId: string;
				};
				const userId = body.userIds[0]!;
				const role = roles[userId]?.[body.outputId] ?? "build";
				return Response.json({
					roles: role === "none" ? {} : { [userId]: role },
				});
			},
		},
	};
	let room = new CollabRoom(state, env as never);
	return {
		wake() {
			room = new CollabRoom(state, env as never);
		},
		send(socket: Socket, frame: CollabClientFrame) {
			return room.webSocketMessage(socket, encodeFrame(frame));
		},
		socket(userId: string) {
			const socket = new Socket();
			const identity: CollabVerifiedIdentity = {
				displayName: userId,
				key: userId,
				kind: "human",
				role: "member",
				verified: true,
			};
			socket.serializeAttachment({
				peerId: sockets.length + 1,
				identity,
				access: { workspaceId: "workspace-1", userId, role: "build" },
			});
			sockets.push(socket);
			return socket;
		},
	};
}

function tab(
	env: ReturnType<typeof setup>,
	userId: string,
	{
		outputId = OUTPUT,
		readRevision,
	}: {
		outputId?: string;
		readRevision?: (revision: number) => Promise<LiveNode[] | undefined>;
	} = {},
) {
	const socket = env.socket(userId);
	let nodes: LiveNode[] = [];
	let composing = false;
	let online = true;
	/** Drop the connection right after the room applied the next ops, before the reply. */
	let dropAfterNextOps = false;
	/** Drop it before the next ops reach the room. */
	let dropBeforeNextOps = false;
	/** Runs once, after the room applied the next ops and before the reply. */
	let beforeNextReply: (() => Promise<unknown>) | undefined;
	/** Runs once, after the room answered the next join and before the tab has it. */
	let beforeNextJoinReply: (() => Promise<unknown>) | undefined;
	let nextId = 1;
	const reply = async <T extends CollabServerFrame["t"]>(
		frame: CollabClientFrame & { id: number },
		type: T,
	) => {
		if (!online) throw new Error("offline");
		await env.send(socket, frame);
		const answer = socket.frames.find(
			(item) =>
				(item.t === type || item.t === "error") &&
				"id" in item &&
				item.id === frame.id,
		);
		if (!answer || answer.t === "error") throw new Error("refused");
		return answer as Extract<CollabServerFrame, { t: T }>;
	};
	const transport: LiveTransport = {
		join: async (offer) => {
			const { view } = await reply(
				{ t: "live.join", id: nextId++, outputId, offer },
				"live.state",
			);
			// The room hands out its own copy; a real reply is a snapshot of it.
			const snapshot = structuredClone(view);
			const meanwhile = beforeNextJoinReply;
			beforeNextJoinReply = undefined;
			await meanwhile?.();
			return snapshot;
		},
		ops: async (ops) => {
			if (dropBeforeNextOps) {
				dropBeforeNextOps = false;
				online = false;
				throw new Error("connection dropped");
			}
			const answer = await reply(
				{ t: "live.ops", id: nextId++, outputId, ops },
				"live.result",
			);
			if (dropAfterNextOps) {
				dropAfterNextOps = false;
				online = false;
				throw new Error("connection dropped");
			}
			const meanwhile = beforeNextReply;
			beforeNextReply = undefined;
			await meanwhile?.();
			return answer;
		},
		stamp: (input) =>
			void env.send(socket, { t: "live.stamp", outputId, ...input }),
	};
	const sync = new LiveDocSync(
		{
			read: () => structuredClone(nodes),
			write: (next) => {
				nodes = structuredClone(next);
			},
			composing: () => composing,
		},
		transport,
		{ readRevision },
	);
	socket.listener = (frame) => {
		if (!online) return;
		if (frame.t === "live.changes") sync.receive(frame);
		if (frame.t === "live.stamp") sync.stamped(frame);
	};
	return {
		sync,
		socket,
		get text() {
			return nodes.map(textOf);
		},
		open(
			revision = REVISION,
			saved = opened,
			draft?: Parameters<LiveDocSync["start"]>[1],
		) {
			nodes = structuredClone(saved);
			return sync.start(
				{
					revision,
					revisionId: `00000000-0000-4000-8000-00000000000${revision}`,
					nodes: saved,
				},
				draft,
			);
		},
		type(index: number, text: string) {
			nodes[index] = p(text);
			return sync.flush();
		},
		set(next: string[]) {
			nodes = next.map(p);
		},
		compose(on: boolean) {
			composing = on;
			if (!on) sync.resume();
		},
		dropAfterNextOps() {
			dropAfterNextOps = true;
		},
		dropBeforeNextOps() {
			dropBeforeNextOps = true;
		},
		beforeNextReply(work: () => Promise<unknown>) {
			beforeNextReply = work;
		},
		beforeNextJoinReply(work: () => Promise<unknown>) {
			beforeNextJoinReply = work;
		},
		reconnect() {
			online = true;
			return sync.reconnect({
				revision: REVISION,
				revisionId: null,
				nodes: [],
			});
		},
	};
}

async function openPair(roles?: Parameters<typeof setup>[0]) {
	const env = setup(roles);
	const ada = tab(env, "ada");
	const grace = tab(env, "grace");
	await ada.open();
	await grace.open();
	return { env, ada, grace };
}

describe("two people editing one document live", () => {
	it("batches a burst of keystrokes and shares the unsaved text even after the room wakes", async () => {
		const { env, ada, grace } = await openPair();
		vi.useFakeTimers();
		try {
			ada.set(["Intro", "The quick brown fox", "The"]);
			ada.sync.changed();
			ada.set(["Intro!", "The quick brown fox", "The end"]);
			ada.sync.changed();
			expect(grace.text[2]).toBe("Closing");
			await vi.runOnlyPendingTimersAsync();
		} finally {
			vi.useRealTimers();
		}
		const expected = ["Intro!", "The quick brown fox", "The end"];
		expect(grace.text).toEqual(expected);
		expect(ada.socket.frames.filter((f) => f.t === "live.result")).toHaveLength(
			1,
		);

		env.wake();
		const reloaded = tab(env, "ada");
		await reloaded.open();
		expect(reloaded.text).toEqual(expected);
	});

	it("keeps both people's changes in separate blocks and in different words of one paragraph", async () => {
		const { ada, grace } = await openPair();
		ada.set(["Intro, edited", "The slow brown fox", "Closing"]);
		grace.set(["Intro", "The quick brown cat", "Closing, signed"]);
		await Promise.all([ada.sync.flush(), grace.sync.flush()]);
		await settle();
		const expected = ["Intro, edited", "The slow brown cat", "Closing, signed"];
		expect(ada.text).toEqual(expected);
		expect(grace.text).toEqual(expected);
	});

	it("keeps one version where both changed the same word and lets the other be restored", async () => {
		const { ada, grace } = await openPair();
		grace.set(["Intro", "The quick green fox", "Closing"]);
		await ada.type(1, "The quick red fox");
		await grace.sync.flush();
		await settle();
		expect(grace.text[1]).toBe("The quick red fox");
		const [kept] = grace.sync.recoveries;
		await grace.sync.restore(kept!.id);
		await settle();
		expect(ada.text[1]).toBe("The quick green fox");
		expect(grace.text[1]).toBe("The quick green fox");
		expect(grace.sync.recoveries).toEqual([]);
	});

	it("lets a deletion stand over an edit to the same block and keeps the edit", async () => {
		const { ada, grace } = await openPair();
		grace.set(["Intro", "The quick brown fox jumps", "Closing"]);
		ada.set(["Intro", "Closing"]);
		await ada.sync.flush();
		await grace.sync.flush();
		await settle();
		expect(grace.text).toEqual(["Intro", "Closing"]);
		expect(grace.sync.recoveries.map((r) => textOf(r.node!))).toEqual([
			"The quick brown fox jumps",
		]);
	});

	it("holds other people's text back while an input method is composing", async () => {
		const { ada, grace } = await openPair();
		grace.compose(true);
		await ada.type(0, "Intro!");
		await settle();
		expect(grace.text[0]).toBe("Intro");
		grace.compose(false);
		expect(grace.text[0]).toBe("Intro!");
		grace.sync.stop();
	});

	it("sends text typed while disconnected after reconnecting, and an op resent after a lost reply lands once", async () => {
		const { ada, grace } = await openPair();
		ada.dropAfterNextOps();
		await ada.type(3, "Added before disconnect");
		ada.set([
			"Intro",
			"The quick brown fox",
			"Closing",
			"Added before disconnect",
			"Added offline",
		]);
		await grace.type(1, "The quick brown fox runs");
		await ada.reconnect();
		await settle();
		const expected = [
			"Intro",
			"The quick brown fox runs",
			"Closing",
			"Added before disconnect",
			"Added offline",
		];
		expect(ada.text).toEqual(expected);
		expect(grace.text).toEqual(expected);
	});

	it("keeps another person's change that arrives while a reconnect is resending", async () => {
		const { ada, grace } = await openPair();
		ada.dropAfterNextOps();
		await ada.type(0, "Intro, resent");
		ada.beforeNextReply(async () => {
			await grace.type(2, "Closing, meanwhile");
			await settle();
		});
		await ada.reconnect();
		await settle();
		const expected = [
			"Intro, resent",
			"The quick brown fox",
			"Closing, meanwhile",
		];
		expect(grace.text).toEqual(expected);
		expect(ada.text).toEqual(expected);
		expect(ada.sync.confirmed.nodes.map(textOf)).toEqual(expected);
	});

	it("keeps text whose first send never reached the room", async () => {
		const { ada, grace } = await openPair();
		ada.dropBeforeNextOps();
		await ada.type(0, "Intro, resent");
		await ada.reconnect();
		await settle();
		const expected = ["Intro, resent", "The quick brown fox", "Closing"];
		expect(grace.text).toEqual(expected);
		expect(ada.text).toEqual(expected);
	});

	it("keeps room changes made after the reconnect snapshots the resent text", async () => {
		const { ada, grace } = await openPair();
		ada.dropBeforeNextOps();
		await ada.type(0, "Intro, resent");
		ada.beforeNextReply(async () => {
			ada.beforeNextJoinReply(async () => {
				await grace.type(2, "Closing, after the snapshot");
			});
		});
		await ada.reconnect();
		await settle();
		expect(ada.text).toEqual([
			"Intro, resent",
			"The quick brown fox",
			"Closing, after the snapshot",
		]);
		expect(ada.sync.confirmed.nodes.map(textOf)).toEqual(grace.text);
	});

	it("keeps what is typed while a reconnect waits for the room's copy", async () => {
		const { ada, grace } = await openPair();
		ada.beforeNextJoinReply(async () => {
			await ada.type(2, "Closing, typed meanwhile");
		});
		await ada.reconnect();
		await settle();
		const expected = [
			"Intro",
			"The quick brown fox",
			"Closing, typed meanwhile",
		];
		expect(ada.text).toEqual(expected);
		expect(grace.text).toEqual(expected);
	});

	it("brings a revision saved outside the room into the room without losing the room's unsaved text", async () => {
		const env = setup();
		const ada = tab(env, "ada");
		await ada.open();
		await ada.type(0, "Intro, unsaved");
		const late = tab(env, "grace", {
			readRevision: async (revision) =>
				revision === REVISION ? opened : undefined,
		});
		await late.open(4, [opened[0]!, opened[1]!, p("Closing, by an agent")]);
		await settle();
		expect(late.text).toEqual([
			"Intro, unsaved",
			"The quick brown fox",
			"Closing, by an agent",
		]);
		expect(ada.text).toEqual(late.text);
		expect(ada.sync.revision).toBe(4);
	});

	it("keeps unsynced text from an earlier visit when its saved base is gone", async () => {
		const env = setup();
		const ada = tab(env, "ada");
		await ada.open();
		await ada.type(1, "The quick brown fox sleeps");
		const grace = tab(env, "grace");
		await grace.open(REVISION, opened, {
			base: null,
			nodes: [p("Intro"), p("The lazy dog"), p("Closing")],
		});
		await settle();
		expect(grace.text).toEqual(ada.text);
		expect(grace.sync.recoveries.map((r) => textOf(r.node!))).toContain(
			"The lazy dog",
		);
	});
});

describe("who may follow and change a document live", () => {
	it("refuses a join without file access and lets a read-only follower receive but not write", async () => {
		const env = setup({
			viewer: { [OUTPUT]: "use" },
			ada: { [FOREIGN]: "none" },
		});
		const ada = tab(env, "ada");
		await ada.open();

		const foreign = tab(env, "ada", { outputId: FOREIGN });
		await expect(foreign.open()).rejects.toThrow();

		const viewer = tab(env, "viewer");
		await viewer.open();
		await viewer.type(2, "Defaced");
		await ada.type(0, "Intro 2");
		await settle();
		expect(ada.text[2]).toBe("Closing");
		expect(viewer.text[0]).toBe("Intro 2");
		expect(foreign.socket.frames.some((f) => f.t === "live.changes")).toBe(
			false,
		);
	});

	it("rechecks edit access while someone keeps typing and stops following when it is revoked", async () => {
		const graceRole = { [OUTPUT]: "build" };
		const { ada, grace } = await openPair({ grace: graceRole });
		await grace.type(0, "Intro A");
		graceRole[OUTPUT] = "none";
		const realNow = Date.now;
		Date.now = () => realNow() + 10_000;
		try {
			await grace.type(0, "Intro AB");
		} finally {
			Date.now = realNow;
		}
		await settle();
		expect(ada.text[0]).toBe("Intro A");
		expect(grace.socket.frames.some((f) => f.t === "live.closed")).toBe(true);
		await ada.type(0, "Intro by Ada");
		await settle();
		expect(grace.text[0]).not.toBe("Intro by Ada");
	});
});
