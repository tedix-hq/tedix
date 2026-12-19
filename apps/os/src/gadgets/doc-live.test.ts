// @vitest-environment node
import { describe, expect, it } from "vite-plus/test";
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

/**
 * Two (or three) document tabs editing one file through a real workspace
 * room. Saves are never made here: everything a tab sees of the other comes
 * through the room, which is what lets text appear while a save is held.
 */

const OUTPUT = "11111111-1111-4111-8111-111111111111";
const FOREIGN = "22222222-2222-4222-8222-222222222222";
const p = (text: string): LiveNode => ({
	type: "paragraph",
	content: text ? [{ type: "text", text }] : [],
});
const texts = (nodes: LiveNode[]) =>
	nodes.map((node) => (node.content ?? []).map((part) => part.text).join(""));

function person(key: string): CollabVerifiedIdentity {
	return {
		displayName: key,
		key,
		kind: "human",
		role: "member",
		verified: true,
	};
}

class Socket implements CollabSocket {
	attachment: unknown = null;
	frames: CollabServerFrame[] = [];
	closed: number | null = null;
	listener?: (frame: CollabServerFrame) => void;
	send(data: ArrayBuffer | Uint8Array | string) {
		if (typeof data !== "string") return;
		const frame = parseServerFrame(data);
		if (!frame) return;
		this.frames.push(frame);
		if (this.listener) queueMicrotask(() => this.listener?.(frame));
	}
	close(code?: number) {
		this.closed = code ?? 1000;
	}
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
	const checks: { userId: string; outputId: string }[] = [];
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
				checks.push({ userId, outputId: body.outputId });
				const role = roles[userId]?.[body.outputId] ?? "build";
				return Response.json({
					roles: role === "none" ? {} : { [userId]: role },
				});
			},
		},
	};
	let room = new CollabRoom(state, env as never);
	return {
		sockets,
		checks,
		values,
		/** A Durable Object wake: memory is gone, storage stays. */
		wake() {
			room = new CollabRoom(state, env as never);
		},
		send(socket: Socket, frame: CollabClientFrame) {
			return room.webSocketMessage(socket, encodeFrame(frame));
		},
		socket(userId: string) {
			const socket = new Socket();
			socket.serializeAttachment({
				peerId: sockets.length + 1,
				identity: person(userId),
				access: { workspaceId: "workspace-1", userId, role: "build" },
			});
			sockets.push(socket);
			return socket;
		},
	};
}

type Setup = ReturnType<typeof setup>;

function tab(env: Setup, userId: string, outputId = OUTPUT) {
	const socket = env.socket(userId);
	let nodes: LiveNode[] = [];
	let composing = false;
	let online = true;
	/** Drop the connection right after the room applied the next ops, before the reply. */
	let dropAfterNextOps = false;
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
		join: async (offer) =>
			(
				await reply(
					{ t: "live.join", id: nextId++, outputId, offer },
					"live.state",
				)
			).view,
		ops: async (ops) => {
			const answer = await reply(
				{ t: "live.ops", id: nextId++, outputId, ops },
				"live.result",
			);
			if (dropAfterNextOps) {
				dropAfterNextOps = false;
				online = false;
				throw new Error("connection dropped");
			}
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
		{ readRevision: async () => undefined },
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
			return texts(nodes);
		},
		open(
			revision: number,
			opened: LiveNode[],
			draft?: Parameters<LiveDocSync["start"]>[1],
		) {
			nodes = structuredClone(opened);
			return sync.start(
				{
					revision,
					revisionId: `00000000-0000-4000-8000-00000000000${revision}`,
					nodes: opened,
				},
				draft,
			);
		},
		/** The person types: the block at `index` becomes `text`. */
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
		async reconnect(revision: number) {
			online = true;
			await sync.reconnect({ revision, revisionId: null, nodes: [] });
		},
	};
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const opened = [p("Intro"), p("The quick brown fox"), p("Closing")];

describe("two people editing one document live", () => {
	it("shows each keystroke burst to the other tab while no save is made, and converges after a reload", async () => {
		const env = setup();
		const ada = tab(env, "ada");
		const grace = tab(env, "grace");
		await ada.open(3, opened);
		await grace.open(3, opened);
		const seen: string[] = [];
		for (const text of ["T", "Th", "The", "The e", "The en", "The end"]) {
			await ada.type(2, text);
			await settle();
			seen.push(grace.text[2]!);
		}
		expect(seen).toEqual(["T", "Th", "The", "The e", "The en", "The end"]);
		// A reload: the room's memory is gone, a new tab opens the old saved revision.
		env.wake();
		const reloaded = tab(env, "ada");
		await reloaded.open(3, opened);
		expect(reloaded.text).toEqual(["Intro", "The quick brown fox", "The end"]);
		expect(grace.text).toEqual(ada.text);
	});

	it("keeps both people's changes in separate blocks and in different words of one paragraph", async () => {
		const env = setup();
		const ada = tab(env, "ada");
		const grace = tab(env, "grace");
		await ada.open(3, opened);
		await grace.open(3, opened);
		ada.set(["Intro, edited", "The slow brown fox", "Closing"]);
		grace.set(["Intro", "The quick brown cat", "Closing, signed"]);
		await Promise.all([ada.sync.flush(), grace.sync.flush()]);
		await settle();
		await Promise.all([ada.sync.flush(), grace.sync.flush()]);
		await settle();
		const expected = ["Intro, edited", "The slow brown cat", "Closing, signed"];
		expect(ada.text).toEqual(expected);
		expect(grace.text).toEqual(expected);
		expect(ada.sync.recoveries).toEqual([]);
	});

	it("keeps one version where both changed the same word and lets the other be restored", async () => {
		const env = setup();
		const ada = tab(env, "ada");
		const grace = tab(env, "grace");
		await ada.open(3, opened);
		await grace.open(3, opened);
		grace.set(["Intro", "The quick green fox", "Closing"]);
		await ada.type(1, "The quick red fox");
		await grace.sync.flush();
		await settle();
		expect(grace.text[1]).toBe("The quick red fox");
		expect(ada.text[1]).toBe("The quick red fox");
		const [kept] = grace.sync.recoveries;
		expect(kept?.author).toBe("grace");
		expect(texts([kept!.node!])).toEqual(["The quick green fox"]);
		await grace.sync.restore(kept!.id);
		await settle();
		expect(ada.text[1]).toBe("The quick green fox");
		expect(grace.text[1]).toBe("The quick green fox");
		expect(ada.sync.recoveries).toEqual([]);
	});

	it("lets a deletion stand over an edit to the same block and keeps the edit", async () => {
		const env = setup();
		const ada = tab(env, "ada");
		const grace = tab(env, "grace");
		await ada.open(3, opened);
		await grace.open(3, opened);
		grace.set(["Intro", "The quick brown fox jumps", "Closing"]);
		ada.set(["Intro", "Closing"]);
		await ada.sync.flush();
		await grace.sync.flush();
		await settle();
		await grace.sync.flush();
		await settle();
		expect(ada.text).toEqual(["Intro", "Closing"]);
		expect(grace.text).toEqual(["Intro", "Closing"]);
		expect(grace.sync.recoveries.map((r) => texts([r.node!])[0])).toEqual([
			"The quick brown fox jumps",
		]);
	});

	it("holds other people's text back while an input method is composing", async () => {
		const env = setup();
		const ada = tab(env, "ada");
		const grace = tab(env, "grace");
		await ada.open(3, opened);
		await grace.open(3, opened);
		grace.compose(true);
		await ada.type(0, "Intro!");
		await settle();
		expect(grace.text[0]).toBe("Intro");
		grace.compose(false);
		expect(grace.text[0]).toBe("Intro!");
	});

	it("sends text typed while disconnected after reconnecting, and an op resent after a lost reply lands once", async () => {
		const env = setup();
		const ada = tab(env, "ada");
		const grace = tab(env, "grace");
		await ada.open(3, opened);
		await grace.open(3, opened);
		ada.dropAfterNextOps();
		await ada.type(0, "Intro paragraph");
		ada.set([
			"Intro paragraph",
			"The quick brown fox",
			"Closing",
			"Added offline",
		]);
		await grace.type(1, "The quick brown fox runs");
		await ada.reconnect(3);
		await settle();
		await grace.sync.flush();
		await settle();
		const expected = [
			"Intro paragraph",
			"The quick brown fox runs",
			"Closing",
			"Added offline",
		];
		expect(ada.text).toEqual(expected);
		expect(grace.text).toEqual(expected);
	});

	it("brings a revision saved outside the room into the room without losing the room's unsaved text", async () => {
		const env = setup();
		const ada = tab(env, "ada");
		await ada.open(3, opened);
		await ada.type(0, "Intro, unsaved");
		// Revision 4 was saved by someone outside the room (an agent, say).
		const external = [
			p("Intro"),
			p("The quick brown fox"),
			p("Closing, by an agent"),
		];
		const late = tab(env, "grace");
		late.sync["hooks"].readRevision = async (revision: number) =>
			revision === 3 ? opened : undefined;
		await late.open(4, external);
		await settle();
		expect(late.text).toEqual([
			"Intro, unsaved",
			"The quick brown fox",
			"Closing, by an agent",
		]);
		expect(ada.text).toEqual(late.text);
		await settle();
		expect(late.sync.revision).toBe(4);
	});

	it("keeps unsynced text from an earlier visit when its saved base is gone", async () => {
		const env = setup();
		const ada = tab(env, "ada");
		await ada.open(3, opened);
		await ada.type(1, "The quick brown fox sleeps");
		const grace = tab(env, "grace");
		await grace.open(3, opened, {
			base: null,
			nodes: [p("Intro"), p("The lazy dog"), p("Closing")],
		});
		await settle();
		expect(grace.text).toEqual(ada.text);
		expect(grace.sync.recoveries.map((r) => texts([r.node!])[0])).toContain(
			"The lazy dog",
		);
	});
});

describe("who may follow and change a document live", () => {
	it("refuses people without access, read-only people's changes, revoked access and files of other workspaces", async () => {
		const env = setup({
			viewer: { [OUTPUT]: "use" },
			stranger: { [OUTPUT]: "none" },
			ada: { [FOREIGN]: "none" },
		});
		const ada = tab(env, "ada");
		await ada.open(3, opened);

		const stranger = tab(env, "stranger");
		await expect(stranger.open(3, opened)).rejects.toThrow();
		const foreign = tab(env, "ada", FOREIGN);
		await expect(foreign.open(3, opened)).rejects.toThrow();

		const viewer = tab(env, "viewer");
		await viewer.open(3, opened);
		// A read-only person's change is refused; they keep following the file.
		await viewer.type(2, "Defaced");
		await settle();
		expect(ada.text[2]).toBe("Closing");

		// A follower that is not subscribed hears nothing.
		const bystander = env.socket("bystander");
		await ada.type(0, "Intro 2");
		await settle();
		expect(bystander.frames).toEqual([]);
		expect(viewer.text[0]).toBe("Intro 2");
		expect(stranger.socket.frames.some((f) => f.t === "live.changes")).toBe(
			false,
		);
	});

	it("rechecks edit access while someone keeps typing and stops following when it is revoked", async () => {
		const roles: Record<string, Record<string, string>> = { grace: {} };
		const env = setup(roles);
		const ada = tab(env, "ada");
		const grace = tab(env, "grace");
		await ada.open(3, opened);
		await grace.open(3, opened);
		await grace.type(0, "Intro A");
		roles.grace![OUTPUT] = "none";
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
