// @vitest-environment node
import { describe, expect, it, vi } from "vite-plus/test";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { history, undo } from "@tiptap/pm/history";
import { CollabRoom } from "@/collab/room";
import type { CollabRoomState, CollabSocket } from "@/collab/collab-access";
import {
	type CollabClientFrame,
	type CollabServerFrame,
	encodeFrame,
	parseServerFrame,
} from "@/collab/protocol";
import type { CollabVerifiedIdentity } from "@/collab/presence";
import { LiveDocSync, type LiveStart } from "./doc-live";
import type { LiveTransport } from "./doc-live-transport";
import { documentSchema } from "@tedix/document-model/schema";

const OUTPUT = "11111111-1111-4111-8111-111111111111";
const FOREIGN = "22222222-2222-4222-8222-222222222222";
const REVISION = 3;
const schema = documentSchema();
const p = (text: string): OsRichTextNode => ({
	type: "paragraph",
	...(text ? { content: [{ type: "text", text }] } : {}),
});
const opened = [p("Intro"), p("The quick brown fox"), p("Closing")];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
	close = vi.fn();
	serializeAttachment(value: unknown) {
		this.attachment = value;
	}
	deserializeAttachment() {
		return this.attachment;
	}
}

function setup(
	roles: Record<string, Record<string, string>> = {},
	fileScoped = false,
) {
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
		setAlarm: async () => {},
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
					outputId?: string;
					document?: { organizationId: string; outputId: string };
				};
				const outputId = body.document?.outputId ?? body.outputId ?? "";
				return Response.json({
					roles: Object.fromEntries(
						body.userIds
							.map((userId) => [userId, roles[userId]?.[outputId] ?? "build"])
							.filter(([, role]) => role !== "none"),
					),
				});
			},
		},
	};
	let room = new CollabRoom(state, env as never);
	return {
		checkAccess: () => room.alarm(),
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
				access: {
					workspaceId: "workspace-1",
					userId,
					role: "build",
					...(fileScoped && {
						document: { organizationId: "org-1", outputId: OUTPUT },
					}),
				},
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
		saved = opened,
		from = undefined as LiveStart | undefined,
		revision = REVISION,
		lag = 0,
		/** What is on screen, when that is not the saved file. */
		shown = undefined as typeof opened | undefined,
	} = {},
) {
	const socket = env.socket(userId);
	let composing = false;
	let online = true;
	/** Lose the connection after the room took the next steps, before the reply. */
	let dropReply = false;
	let nextId = 1;
	const ask = async <T extends CollabServerFrame["t"]>(
		frame: CollabClientFrame & { id: number },
		type: T,
	) => {
		await wait(lag);
		if (!online) throw new Error("offline");
		await env.send(socket, frame);
		await wait(lag);
		if (dropReply && type === "live.result") {
			dropReply = online = false;
			throw new Error("connection dropped");
		}
		const answer = socket.frames.find(
			(item) =>
				(item.t === type || item.t === "error") &&
				"id" in item &&
				item.id === frame.id,
		);
		if (!answer || answer.t === "error") throw new Error("refused");
		return answer as Extract<CollabServerFrame, { t: T }>;
	};
	const id = () => ({ id: nextId++, outputId });
	const transport: LiveTransport = {
		join: async (offer, at) =>
			structuredClone(
				(await ask({ t: "live.join", ...id(), offer, at }, "live.state")).view,
			),
		steps: (input) =>
			ask({ t: "live.steps", ...id(), ...input }, "live.result"),
		saved: (input) =>
			ask({ t: "live.saved", ...id(), ...input }, "live.result"),
		stamp: (input) =>
			void env.send(socket, { t: "live.stamp", outputId, ...input }),
	};
	const doc = schema.nodeFromJSON({ type: "doc", content: shown ?? saved });
	let state = EditorState.create({ doc });
	const failed = vi.fn();
	const sync = new LiveDocSync(
		{
			get state() {
				return state;
			},
			dispatch: (tr) => void (state = state.apply(tr)),
			addPlugins: (plugins) => void (state = state.reconfigure({ plugins })),
			composing: () => composing,
		},
		transport,
		from ?? { doc },
		{ onFailure: failed },
	);
	socket.listener = (frame) => {
		void wait(lag).then(() => {
			if (!online || dropReply) return;
			if (frame.t === "live.steps") sync.receive(frame);
			if (frame.t === "live.stamp") sync.stamped(frame);
		});
	};
	const at = (index: number) => {
		let end = 0;
		for (let i = 0; i <= index; i++) end += state.doc.child(i).nodeSize;
		return end - 1;
	};
	return {
		sync,
		socket,
		failed,
		get text() {
			return state.doc.content.content.map((node) => node.textContent);
		},
		get doc() {
			return state.doc;
		},
		join: () =>
			sync.join({ revision, revisionId: `rev-${revision}`, nodes: saved }),
		edit(change: (tr: typeof state.tr) => typeof state.tr) {
			state = state.apply(change(state.tr));
			sync.changed();
		},
		/** Type at the end of a block. */
		type(index: number, text: string) {
			this.edit((tr) =>
				tr
					.setSelection(TextSelection.create(tr.doc, at(index)))
					.insertText(text),
			);
		},
		share: () => sync.share(1000),
		compose(on: boolean) {
			composing = on;
			if (!on) sync.resume();
		},
		dropReply: () => void (dropReply = true),
		online(on: boolean) {
			online = on;
		},
	};
}

async function openPair(
	roles?: Parameters<typeof setup>[0],
	fileScoped = false,
) {
	const env = setup(roles, fileScoped);
	const ada = tab(env, "ada");
	const grace = tab(env, "grace");
	await ada.join();
	await grace.join();
	return { env, ada, grace };
}

describe("two people editing one document live", () => {
	it("keeps the Undo range for typing that happened before joining", async () => {
		const doc = schema.nodeFromJSON({ type: "doc", content: [p("Delivery")] });
		let state = EditorState.create({ doc, plugins: [history()] });
		state = state.apply(state.tr.insertText(" warehouse", 9));
		const transport: LiveTransport = {
			join: async () => {
				throw new Error("room unavailable");
			},
			steps: vi.fn(),
			saved: vi.fn(),
			stamp: vi.fn(),
		};
		const sync = new LiveDocSync(
			{
				get state() {
					return state;
				},
				dispatch: (tr) => void (state = state.apply(tr)),
				addPlugins: (plugins) =>
					void (state = state.reconfigure({
						plugins: [...state.plugins, ...plugins],
					})),
				composing: () => false,
			},
			transport,
			{ doc },
		);
		await expect(
			sync.join({ revision: 1, revisionId: null, nodes: [p("Delivery")] }),
		).rejects.toThrow("room unavailable");
		sync.stop();
		expect(sync.draft.unsent?.map(({ s }) => s)).toEqual([
			{
				stepType: "replace",
				from: 9,
				to: 9,
				slice: { content: [{ type: "text", text: " warehouse" }] },
			},
		]);
		expect(undo(state, (tr) => void (state = state.apply(tr)))).toBe(true);
		expect(state.doc.eq(doc)).toBe(true);
	});

	it("ends with one copy for everyone, whatever they change and however slow they are", async () => {
		const env = setup();
		const tabs = [0, 5, 40].map((lag, i) => tab(env, `person ${i}`, { lag }));
		await Promise.all(tabs.map((each) => each.join()));
		let seed = 7;
		const some = (n: number) => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return (seed >> 8) % n;
		};
		const change = (each: (typeof tabs)[number], word: string) =>
			each.edit((tr) => {
				const blocks: number[] = [];
				tr.doc.forEach((_, offset) => void blocks.push(offset));
				const pos = blocks[some(blocks.length)]!;
				const node = tr.doc.nodeAt(pos)!;
				const inside = pos + 1 + some(node.content.size + 1);
				switch (some(6)) {
					case 0:
						return tr.setBlockType(
							pos + 1,
							pos + 1,
							node.type.name === "heading"
								? schema.nodes.paragraph!
								: schema.nodes.heading!,
						);
					case 1:
						return tr.split(inside);
					case 2:
						return tr.delete(pos + 1, inside);
					case 3:
						return tr.addMark(pos + 1, inside, schema.marks.bold!.create());
					default:
						return tr.insertText(word, inside);
				}
			});
		await Promise.all(
			tabs.map(async (each, i) => {
				for (let n = 0; n < 40; n++) {
					change(each, ` ${i}.${n} `);
					await wait(some(30));
				}
			}),
		);
		await vi.waitFor(
			() => {
				for (const each of tabs) {
					expect(each.sync.settled).toBe(true);
					expect(each.doc.toJSON()).toEqual(tabs[0]!.doc.toJSON());
				}
			},
			{ timeout: 8_000 },
		);
		for (const each of tabs) expect(each.failed).not.toHaveBeenCalled();
		// The room reads the same copy back from storage.
		env.wake();
		const late = tab(env, "late");
		await late.join();
		expect(late.doc.toJSON()).toEqual(tabs[0]!.doc.toJSON());
		expect(late.sync.savedVersion).toBeLessThan(late.sync.confirmed.version);
	}, 20_000);

	it("keeps text typed into a part the other removes or turns into a heading", async () => {
		const { ada, grace } = await openPair();
		ada.type(1, " jumps");
		grace.edit((tr) => {
			const start = tr.doc.child(0).nodeSize;
			return tr
				.setBlockType(1, 1, schema.nodes.heading!, { level: 1 })
				.delete(start, start + tr.doc.child(1).nodeSize);
		});
		ada.type(0, " by Ada");
		await vi.waitFor(() => {
			expect(ada.sync.settled && grace.sync.settled).toBe(true);
			expect(ada.doc.toJSON()).toEqual(grace.doc.toJSON());
		});
		expect(ada.text.join("|")).toContain("jumps");
		expect(ada.text[0]).toBe("Intro by Ada");
		expect(ada.doc.child(0).type.name).toBe("heading");
	});

	it("keeps the words someone else writes at the edge of text being typed over", async () => {
		const { ada, grace } = await openPair();
		const start = ada.doc.child(0).nodeSize + 1;
		// "quick" in "The quick brown fox".
		ada.edit((tr) =>
			tr.setSelection(TextSelection.create(tr.doc, start + 4, start + 9)),
		);
		grace.edit((tr) => tr.insertText("very ", start + 4));
		grace.edit((tr) => tr.insertText("ish", start + 14));
		await grace.share();
		await vi.waitFor(() => expect(ada.text).toEqual(grace.text));
		ada.edit((tr) => tr.insertText("slow"));
		await vi.waitFor(() => {
			expect(ada.sync.settled && grace.sync.settled).toBe(true);
			expect(grace.text[1]).toBe("The very slowish brown fox");
		});
	});

	it("holds other people's text back while an input method is composing", async () => {
		const { ada, grace } = await openPair();
		ada.compose(true);
		ada.type(0, " 日");
		grace.type(1, " jumps");
		await grace.share();
		await wait(5);
		expect(ada.text[1]).toBe("The quick brown fox");
		ada.compose(false);
		await vi.waitFor(() => expect(grace.text).toEqual(ada.text));
		expect(ada.text.slice(0, 2)).toEqual([
			"Intro 日",
			"The quick brown fox jumps",
		]);
	});

	it.each(["the same tab", "the tab opened again"])(
		"adds text once when the reply to it was lost and %s joins again",
		async (which) => {
			const { env, ada, grace } = await openPair(undefined, true);
			ada.dropReply();
			ada.type(0, " once");
			await vi.waitFor(() => expect(grace.text[0]).toBe("Intro once"));
			await vi.waitFor(() => expect(ada.failed).toHaveBeenCalled());
			ada.type(2, " offline");
			grace.type(0, " more");
			await grace.share();
			let back = ada;
			if (which === "the same tab") ada.online(true);
			else {
				back = tab(env, "ada", {
					shown: ada.doc.toJSON().content,
					from: ada.sync.draft,
				});
				ada.sync.stop();
			}
			expect(back.text[2]).toBe("Closing offline");
			await back.join();
			await back.share();
			await wait(5);
			const expected = [
				"Intro once more",
				"The quick brown fox",
				"Closing offline",
			];
			expect([back.text, grace.text]).toEqual([expected, expected]);
		},
	);

	it("brings a revision saved outside the room in without losing the room's unsaved text", async () => {
		const { ada, grace } = await openPair();
		ada.type(1, " jumps");
		await ada.share();
		const file = [p("Intro by an agent"), p("The quick red fox"), p("Closing")];
		const saved = { revision: 4, revisionId: "rev-4", nodes: file };
		// Both tabs may report it; it counts once.
		expect(
			await Promise.all([
				ada.sync.takeSaved(saved),
				grace.sync.takeSaved(saved),
			]),
		).toEqual([true, true]);
		const expected = [
			"Intro by an agent",
			"The quick red fox jumps",
			"Closing",
		];
		expect([ada.text, grace.text]).toEqual([expected, expected]);
	});

	it("keeps the room's words when a file saved outside it only happens to end alike", async () => {
		const { ada, grace } = await openPair();
		ada.type(1, " tomorrow");
		await ada.share();
		const file = [
			p("Intro"),
			p("The quick brown fox sleeps until tomorrow"),
			p("Closing"),
		];
		await grace.sync.takeSaved({
			revision: 4,
			revisionId: "rev-4",
			nodes: file,
		});
		const expected = [
			"Intro",
			"The quick brown fox tomorrow sleeps until tomorrow",
			"Closing",
		];
		expect([ada.text, grace.text]).toEqual([expected, expected]);
	});

	it("adds nothing when a tab offers a save of the room's own copy whose report was lost", async () => {
		const { env, ada } = await openPair();
		ada.type(1, " one two");
		await ada.share();
		const nodes = ada.doc.content.toJSON() as typeof opened;
		ada.type(1, " three four");
		await ada.share();
		const late = tab(env, "grace", { saved: nodes, revision: 4 });
		await late.join();
		expect(late.text[1]).toBe("The quick brown fox one two three four");
		expect(ada.text).toEqual(late.text);
	});

	it.each(["none", "use"])(
		"limits a shared editor to one document and disconnects after access becomes %s",
		async (role) => {
			const graceRole = { [OUTPUT]: "build" };
			const { env, ada, grace } = await openPair({ grace: graceRole }, true);
			const selection = {
				path: `place:${OUTPUT}:text`,
				anchor: 4,
				head: 4,
				space: "rich-text",
			};
			await env.send(ada.socket, {
				t: "presence",
				state: {
					selection,
					location: { surface: "chat", artifactLabel: "Private chat" },
				},
			});
			await env.send(grace.socket, { t: "presence", state: {} });
			expect(grace.socket.frames.at(-1)).toMatchObject({
				t: "presence",
				peers: [
					[1, { user: { displayName: "ada" }, selection }],
					[2, { user: { displayName: "grace" } }],
				],
			});
			const foreign = tab(env, "grace", { outputId: FOREIGN });
			await expect(foreign.join()).rejects.toThrow();
			await env.send(grace.socket, { t: "base", id: 100 });
			expect(grace.socket.frames.at(-1)).toMatchObject({ t: "error", id: 100 });
			expect(JSON.stringify(grace.socket.frames)).not.toContain("Private chat");
			expect(JSON.stringify(grace.socket.frames)).not.toContain(FOREIGN);
			graceRole[OUTPUT] = role;
			await env.checkAccess();
			expect(grace.socket.close).toHaveBeenCalledWith(4003, expect.any(String));
			expect(ada.socket.frames.at(-1)).toMatchObject({
				t: "presence",
				peers: [[1, { user: { displayName: "ada" } }]],
			});
			const count = grace.socket.frames.length;
			ada.type(0, " afterward");
			await ada.share();
			expect(grace.socket.frames).toHaveLength(count);
		},
	);

	it("refuses a join without file access and lets a read-only follower receive but not write", async () => {
		const env = setup({
			viewer: { [OUTPUT]: "use" },
			ada: { [FOREIGN]: "none" },
		});
		const ada = tab(env, "ada");
		await ada.join();
		const foreign = tab(env, "ada", { outputId: FOREIGN });
		await expect(foreign.join()).rejects.toThrow();
		const viewer = tab(env, "viewer");
		await viewer.join();
		viewer.type(2, " defaced");
		await vi.waitFor(() => expect(viewer.failed).toHaveBeenCalled());
		ada.type(0, " 2");
		await ada.share();
		await wait(5);
		expect(ada.text).toEqual(["Intro 2", "The quick brown fox", "Closing"]);
		expect(viewer.text[0]).toBe("Intro 2");
		expect(foreign.socket.frames.some((f) => f.t === "live.steps")).toBe(false);
	});

	it("rechecks edit access while someone keeps typing and stops following when it is revoked", async () => {
		const graceRole = { [OUTPUT]: "build" };
		const { ada, grace } = await openPair({ grace: graceRole });
		grace.type(0, " A");
		await grace.share();
		graceRole[OUTPUT] = "none";
		const realNow = Date.now;
		Date.now = () => realNow() + 10_000;
		try {
			grace.type(0, "B");
			await vi.waitFor(() => expect(grace.failed).toHaveBeenCalled());
		} finally {
			Date.now = realNow;
		}
		expect(ada.text[0]).toBe("Intro A");
		expect(grace.socket.frames.some((f) => f.t === "live.closed")).toBe(true);
		ada.type(0, " by Ada");
		await ada.share();
		await wait(5);
		expect(grace.text[0]).toBe("Intro AB");
	});
});
