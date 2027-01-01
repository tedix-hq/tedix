// @vitest-environment node
import { describe, expect, it, vi } from "vite-plus/test";
import { LiveDocuments } from "./live-documents";
import { CollabRoom } from "./room";
import { COLLAB_ACCESS_CHECK_MS } from "./collab-room-auth";
import type {
	CollabRoomState,
	CollabSocket,
	SocketAttachment,
} from "./collab-access";
import {
	COLLAB_DOC_PATH,
	type CollabServerFrame,
	encodeFrame,
	MAX_MESSAGE_BYTES,
	parseServerFrame,
} from "./protocol";
import {
	COLLAB_PRESENCE_HEADER,
	type CollabVerifiedIdentity,
} from "./presence";
import type {
	RepositoryCandidateDescriptor,
	RepositoryCandidateState,
} from "@tedix/api-contract/schemas/repository-candidate";
import {
	repositoryCandidateDocKey,
	repositoryCandidateRoomName,
} from "@tedix/api-contract/utils/repository-candidate";
import {
	WORKSPACE_ROOM_APP_STATE_PATH,
	WORKSPACE_ROOM_OUTPUT_REVISION_PATH,
} from "@tedix/api-contract/utils/workspace-room";
import type { CodeChangeSubmission } from "./ot/wire";

const identity: CollabVerifiedIdentity = {
	displayName: "Ada",
	key: "opaque-ada",
	kind: "human",
	role: "owner",
	verified: true,
};
const other: CollabVerifiedIdentity = {
	displayName: "Grace",
	key: "opaque-grace",
	kind: "human",
	role: "member",
	verified: true,
};
const ACCESS_CHANGED = "Workspace access changed; reconnect.";
const OPEN_FAILED = "This file could not be opened. Try again.";

class FakeSocket implements CollabSocket {
	attachment: unknown = null;
	frames: CollabServerFrame[] = [];
	send(data: ArrayBuffer | Uint8Array | string) {
		if (typeof data !== "string") return;
		const frame = parseServerFrame(data);
		if (frame) this.frames.push(frame);
	}
	close = vi.fn();
	serializeAttachment(value: unknown) {
		this.attachment = value;
	}
	deserializeAttachment() {
		return this.attachment;
	}
	of<T extends CollabServerFrame["t"]>(
		type: T,
	): Extract<CollabServerFrame, { t: T }>[] {
		return this.frames.filter(
			(frame): frame is Extract<CollabServerFrame, { t: T }> =>
				frame.t === type,
		);
	}
}

/** A socket as a fresh room finds it after hibernation: only its attachment. */
function hibernated(attachment: Partial<SocketAttachment>) {
	const socket = new FakeSocket();
	socket.serializeAttachment({ peerId: 1, identity, ...attachment });
	return socket;
}

function state(sockets: FakeSocket[] = []) {
	const values = new Map<string, unknown>();
	return {
		storage: {
			get: async <T>(key: string) => values.get(key) as T | undefined,
			list: async <T>({ prefix }: { prefix: string }) =>
				new Map(
					[...values]
						.filter(([key]) => key.startsWith(prefix))
						.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				) as Map<string, T>,
			put: async (key: string, value: unknown) => void values.set(key, value),
			delete: async (key: string) => void values.delete(key),
			getAlarm: async () => null,
			setAlarm: vi.fn(async (_at: number) => {}),
		},
		acceptWebSocket: (ws: CollabSocket) => void sockets.push(ws as FakeSocket),
		getWebSockets: () => sockets,
	} satisfies CollabRoomState;
}

function roles(lookup: (request: Request) => Response | Promise<Response>) {
	const requests: Request[] = [];
	const fetch = vi.fn(async (request: Request) => {
		requests.push(request);
		return lookup(request);
	});
	return { requests, env: { API_SERVICE: { fetch } }, fetch };
}

function upgrade(
	presence: CollabVerifiedIdentity | null,
	access?: SocketAttachment["access"],
) {
	return new Request("https://collab.internal/", {
		headers: {
			Upgrade: "websocket",
			...(presence
				? { [COLLAB_PRESENCE_HEADER]: JSON.stringify(presence) }
				: {}),
			...(access ? { "X-Tedix-Collab-Access": JSON.stringify(access) } : {}),
		},
	});
}

/** `WebSocketPair` is a Workers global; the room only needs a pair to accept. */
async function connect(
	room: CollabRoom,
	presence: CollabVerifiedIdentity = identity,
	access?: SocketAttachment["access"],
): Promise<FakeSocket> {
	const server = new FakeSocket();
	const globals = globalThis as { WebSocketPair?: unknown };
	const previous = globals.WebSocketPair;
	globals.WebSocketPair = function WebSocketPairFake() {
		return { 0: new FakeSocket(), 1: server };
	};
	try {
		await room.fetch(upgrade(presence, access));
	} catch {
		// `new Response(null, {status: 101})` throws under Node's undici, after the
		// upgrade has already accepted the socket and sent `hello`.
	} finally {
		globals.WebSocketPair = previous;
	}
	return server;
}

function submission(
	overrides: Partial<CodeChangeSubmission> = {},
): CodeChangeSubmission {
	return {
		generation: 0,
		revision: 0,
		clientId: "client-a",
		seq: 1,
		change: [[COLLAB_DOC_PATH, { edit: [5, [0, " world"]] }]],
		...overrides,
	};
}

describe("CollabRoom requests", () => {
	it("passes an app's state notice to every open tab and nothing else it carries", async () => {
		const room = new CollabRoom(state());
		const post = (body: unknown) =>
			room.fetch(
				new Request(`https://collab.internal${WORKSPACE_ROOM_APP_STATE_PATH}`, {
					method: "POST",
					body: JSON.stringify(body),
				}),
			);
		const tabs = [await connect(room), await connect(room, other)];
		const appId = "22222222-2222-4222-8222-222222222222";
		expect((await post({ appId: "not-an-app" })).status).toBe(400);
		expect((await post({ appId, state: "private" })).status).toBe(204);
		for (const tab of tabs)
			expect(tab.of("app")).toEqual([{ t: "app", appId }]);
	});

	it("lets a newcomer in when a full room holds tabs that went silent", async () => {
		const old = Date.now() - 10 * 60_000;
		const sockets = Array.from({ length: 64 }, (_, index) =>
			hibernated({ peerId: index + 1, heardAt: index < 31 ? old : Date.now() }),
		);
		const room = new CollabRoom(state(sockets));
		const newcomer = await connect(room, other);
		expect(newcomer.of("hello")).toHaveLength(1);
		expect(sockets[0]!.close).toHaveBeenCalled();
		expect(sockets[31]!.close).not.toHaveBeenCalled();
	});

	it("refuses an upgrade without the Worker's verified presence envelope", async () => {
		const room = new CollabRoom(state());
		expect((await room.fetch(upgrade(null))).status).toBe(403);
	});

	it.each([
		[WORKSPACE_ROOM_OUTPUT_REVISION_PATH, 10_000_000],
		["/__internal/app-draft", MAX_MESSAGE_BYTES + 1],
	])(
		"rejects oversized %s requests before reading the body",
		async (path, length) => {
			const request = new Request(`https://collab.internal${path}`, {
				method: "POST",
				headers: { "Content-Length": String(length) },
				body: "{}",
			});
			expect((await new CollabRoom(state()).fetch(request)).status).toBe(413);
			expect(request.bodyUsed).toBe(false);
		},
	);
});

it("does not take a save made from another copy for a save of its own", async () => {
	const stored = new Map<string, unknown>();
	const storage = {
		list: async ({ prefix }: { prefix: string }) =>
			new Map([...stored].filter(([key]) => key.startsWith(prefix))),
		put: async (key: string, value: unknown) => {
			stored.set(key, structuredClone(value));
		},
		delete: async (key: string) => void stored.delete(key),
	} as unknown as ConstructorParameters<typeof LiveDocuments>[0];
	const p = (text: string) => ({
		type: "paragraph",
		content: [{ type: "text", text }],
	});
	const saved = { revision: 3, revisionId: "rev-3", nodes: [p("Saved")] };
	const live = new LiveDocuments(storage);
	const { view } = await live.join("doc", saved);
	const next = { revision: 4, revisionId: "rev-4" };
	// The save of a tab still in another room, which counts its own changes.
	expect(await live.stamp("doc", { ...next, seq: 7 })).toBeNull();
	// So the next tab brings that file in, instead of showing the old text.
	const late = await new LiveDocuments(storage).join("doc", {
		...next,
		nodes: [p("Saved elsewhere")],
	});
	expect(late.view.nodes![0]).toMatchObject(p("Saved elsewhere"));
	expect(late.view.epoch).toBe(view.epoch);
	// A copy marked as saved in a file it does not hold is put right.
	const newer = { revision: 5, revisionId: "rev-5" };
	await live.stamp("doc", { ...newer, seq: view.version });
	const right = await live.join("doc", { ...newer, nodes: [p("Newer")] });
	expect(right.view.nodes![0]).toMatchObject(p("Newer"));
});

describe("CollabRoom messages", () => {
	it.each([
		{
			event: "collab_base_failed",
			open: async (room: CollabRoom, socket: FakeSocket) => {
				await room.webSocketMessage(socket, encodeFrame({ t: "base", id: 1 }));
				socket.frames = [];
				return encodeFrame({ t: "base", id: 2 });
			},
		},
		{
			event: "collab_live_join_failed",
			open: async () =>
				encodeFrame({
					t: "live.join",
					id: 2,
					outputId: "00000000-0000-0000-0000-000000000001",
					offer: { revision: 0, revisionId: null, nodes: [] },
				}),
		},
	])(
		"logs $event and sends only the file-open error",
		async ({ event, open }) => {
			const socket = hibernated({
				access: { workspaceId: "workspace-1", userId: "guest" },
			});
			const roomState = state([socket]);
			const { env } = roles(() => Response.json({ roles: { guest: "use" } }));
			const room = new CollabRoom(roomState, env);
			const frame = await open(room, socket);
			const storageError = new Error("Internal storage read failed");
			vi.spyOn(roomState.storage, "list").mockRejectedValueOnce(storageError);
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				await room.webSocketMessage(socket, frame);
				expect(socket.frames).toEqual([
					{ t: "error", id: 2, message: OPEN_FAILED },
				]);
				expect(log).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						event,
						exception: expect.objectContaining({
							message: storageError.message,
						}),
					}),
				);
			} finally {
				log.mockRestore();
			}
		},
	);

	it("attributes a row to the socket's verified identity, never to the client's claim", async () => {
		const sockets: FakeSocket[] = [];
		const room = new CollabRoom(state(sockets));
		const socket = await connect(room, other);
		await room.webSocketMessage(
			socket,
			encodeFrame({
				t: "base",
				id: 1,
				seed: {
					revision: 3,
					revisionId: "rev-3",
					files: [[COLLAB_DOC_PATH, "hello"]],
				},
			}),
		);
		await room.webSocketMessage(
			socket,
			encodeFrame({
				t: "submit",
				id: 2,
				submission: submission({ clientId: "spoofed" }),
			}),
		);
		expect(socket.of("row")[0]?.row.author).toEqual(other);
	});

	it("overwrites spoofed identity and strips private fields before broadcast", async () => {
		const room = new CollabRoom(state());
		const first = await connect(room);
		const second = await connect(room, other);
		const location = { surface: "canvas", artifactKind: "output" };
		const selection = { path: COLLAB_DOC_PATH, anchor: 2, head: 5 };
		await room.webSocketMessage(
			first,
			encodeFrame({
				t: "presence",
				state: {
					user: { displayName: "Spoofed", email: "private@example.com" },
					location,
					selection,
					token: "never broadcast",
				},
			}),
		);
		expect(
			second
				.of("presence")
				.at(-1)
				?.peers.map(([, peer]) => peer),
		).toEqual([{ user: identity, location, selection }]);
	});
});

describe("live workspace access", () => {
	it("shares only the task roster and removes a peer whose task access changed", async () => {
		const task = {
			organizationId: "org-1",
			workItemId: "11111111-1111-4111-8111-111111111111",
		};
		const { env, requests } = roles(() =>
			Response.json({ roles: { owner: "build" } }),
		);
		const room = new CollabRoom(state(), env);
		const editor = await connect(room, identity, {
			workspaceId: task.workItemId,
			userId: "editor",
			task,
		});
		const owner = await connect(room, other, {
			workspaceId: task.workItemId,
			userId: "owner",
			task,
		});
		await room.webSocketMessage(
			editor,
			encodeFrame({
				t: "presence",
				state: { user: other, location: { surface: "canvas" } },
			}),
		);
		expect(
			owner
				.of("presence")
				.at(-1)
				?.peers.map(([, peer]) => peer),
		).toEqual([{ user: identity }]);
		await room.alarm();
		expect(await requests[0]!.json()).toEqual({
			task,
			userIds: ["editor", "owner"],
		});
		expect(editor.close).toHaveBeenCalledWith(
			4003,
			"Task edit access changed; reconnect.",
		);
		expect(owner.of("presence").at(-1)?.peers).toEqual([]);
	});

	it("uses the document's suggestion name after socket hibernation", async () => {
		const socket = hibernated({
			access: {
				workspaceId: "workspace-1",
				userId: "guest",
				suggestionAuthorName: "Kai Berg",
			},
		});
		const { env } = roles(() => Response.json({ roles: { guest: "build" } }));
		const room = new CollabRoom(state([socket]), env);
		await room.webSocketMessage(
			socket,
			encodeFrame({
				t: "live.join",
				id: 2,
				outputId: "00000000-0000-0000-0000-000000000001",
				offer: { revision: 0, revisionId: null, nodes: [] },
			}),
		);
		expect(socket.of("live.state")[0]?.view.you).toEqual({
			by: identity.key,
			name: "Kai Berg",
		});
	});

	it("arms a durable check on open and keeps a reconnected use session until removal", async () => {
		let role: string | null = "use";
		const { env } = roles(() => Response.json({ roles: { guest: role } }));
		const roomState = state();
		const openedAt = Date.now();
		const socket = await connect(new CollabRoom(roomState, env), identity, {
			workspaceId: "workspace-1",
			userId: "guest",
			role: "use",
		});
		expect(socket.of("hello")).toHaveLength(1);
		await new CollabRoom(roomState, env).alarm();
		expect(socket.close).not.toHaveBeenCalled();
		const checks = roomState.storage.setAlarm.mock.calls.map(([at]) => at);
		expect(checks).toHaveLength(2);
		for (const at of checks)
			expect(at).toBeGreaterThanOrEqual(openedAt + 30_000);
		role = null;
		await new CollabRoom(roomState, env).alarm();
		expect(socket.close).toHaveBeenCalledWith(4003, ACCESS_CHANGED);
	});

	it.each([null, "use", "unavailable"])(
		"cuts %s peers after hibernation and keeps the owner connected",
		async (role) => {
			const removed = hibernated({
				access: { workspaceId: "workspace-1", userId: "guest" },
			});
			const owner = hibernated({
				peerId: 2,
				identity: other,
				access: { workspaceId: "workspace-1", userId: "owner" },
			});
			const roomState = state([removed, owner]);
			const { env, requests } = roles(() =>
				role === "unavailable"
					? new Response(null, { status: 503 })
					: Response.json({ roles: { guest: role, owner: "build" } }),
			);
			await new CollabRoom(roomState, env).alarm();
			expect(removed.close).toHaveBeenCalledWith(4003, ACCESS_CHANGED);
			expect(owner.close).toHaveBeenCalledTimes(role === "unavailable" ? 1 : 0);
			expect(requests).toHaveLength(1);
			expect(await requests[0]!.json()).toEqual({
				workspaceId: "workspace-1",
				userIds: ["guest", "owner"],
			});
			for (const header of ["Cookie", "Authorization", "X-API-Key"])
				expect(requests[0]!.headers.has(header)).toBe(false);
			await new CollabRoom(roomState, env).webSocketMessage(
				removed,
				encodeFrame({ t: "presence", state: { user: { name: "Forged" } } }),
			);
			expect(removed.frames).toEqual([]);
			if (role === "unavailable")
				expect(roomState.storage.setAlarm).not.toHaveBeenCalled();
			else {
				expect(owner.frames.at(-1)).toMatchObject({ t: "presence", peers: [] });
				expect(roomState.storage.setAlarm).toHaveBeenCalledOnce();
				expect(
					roomState.storage.setAlarm.mock.calls[0]![0],
				).toBeLessThanOrEqual(Date.now() + COLLAB_ACCESS_CHECK_MS);
			}
		},
	);

	it("rechecks the exact proposal and base after hibernation and cuts a closed scope", async () => {
		const appDraft = {
			gadgetId: "app",
			proposalId: "proposal",
			baseRevisionId: "base",
		};
		const socket = hibernated({
			access: {
				workspaceId: "workspace-1",
				userId: "builder",
				role: "build",
				appDraft,
			},
		});
		const { env, requests } = roles(() => Response.json({ roles: {} }));
		await new CollabRoom(state([socket]), env).alarm();
		expect(await requests[0]!.json()).toEqual({
			workspaceId: "workspace-1",
			userIds: ["builder"],
			appDraft,
		});
		expect(socket.close).toHaveBeenCalledWith(4003, ACCESS_CHANGED);
	});
});

describe("Work repository candidates", () => {
	const scope = {
		organizationId: "org-example",
		workItemId: "11111111-1111-4111-8111-111111111111",
		attemptId: "22222222-2222-4222-8222-222222222222",
		admissionId: "33333333-3333-4333-8333-333333333333",
		baseRevision: "a".repeat(40),
		selectionDigest: "b".repeat(64),
	};
	const descriptor: RepositoryCandidateDescriptor = {
		version: 1,
		...scope,
		repositoryId: "example-repo",
		repositoryName: "work-example",
		files: [
			{ path: "client.js", blobRevision: "c".repeat(40), bytes: 6 },
			{ path: "server.js", blobRevision: "d".repeat(40), bytes: 6 },
		],
		roomName: repositoryCandidateRoomName(scope),
		docKey: repositoryCandidateDocKey(scope),
		createdAt: "2026-11-03T00:00:00.000Z",
	};
	const files = { "client.js": "client", "server.js": "server" };
	const actor = {
		key: "verified-native-agent",
		kind: "external_agent",
		displayName: "Agent",
		role: "build",
		verified: true,
	};
	function call(
		room: CollabRoom,
		operation: string,
		extra: Record<string, unknown> = {},
	) {
		return room.fetch(
			new Request("https://room/__internal/repository-candidate", {
				method: "POST",
				body: JSON.stringify({ operation, descriptor, actor, ...extra }),
			}),
		);
	}
	async function revision(room: CollabRoom) {
		const saved = (await (
			await call(room, "read")
		).json()) as RepositoryCandidateState;
		return saved.snapshot.position.revision;
	}
	let allowed = true;
	async function setup() {
		allowed = true;
		const sockets: FakeSocket[] = [];
		const roomState = state(sockets);
		const { env } = roles(() =>
			Response.json(
				allowed
					? {
							allowed,
							expiresAt: new Date(Date.now() + 60000).toISOString(),
							roles: { owner: "build" },
						}
					: { allowed, roles: {}, expiresAt: null },
			),
		);
		const room = new CollabRoom(roomState, env);
		expect((await call(room, "initialize", { files })).status).toBe(200);
		const socket = hibernated({
			peerId: 7,
			repositoryAccess: { descriptor, userId: "owner" },
		});
		sockets.push(socket);
		return { room, roomState, env, socket };
	}

	it.each([
		[["outside", { set: "x" }]],
		[["client.js", { remove: true }]],
		[["client.js", { set: "replacement" }]],
	])(
		"refuses non-edit operations and never advances the candidate",
		async (change) => {
			const { room } = await setup();
			const response = await call(room, "submit", {
				submission: submission({
					change: [change] as CodeChangeSubmission["change"],
				}),
			});
			expect(response.status).toBe(409);
			expect(await revision(room)).toBe(0);
		},
	);

	it("closes revoked peers after hibernation before accepting another mutation", async () => {
		const { roomState, env, socket } = await setup();
		allowed = false;
		const woken = new CollabRoom(roomState, env);
		await woken.webSocketMessage(
			socket,
			encodeFrame({
				t: "submit",
				id: 1,
				submission: submission({
					change: [["client.js", { edit: [6, [0, " denied"]] }]],
				}),
			}),
		);
		expect(socket.close).toHaveBeenCalledWith(
			4003,
			expect.stringContaining("Repository authority"),
		);
		expect((await call(woken, "read")).status).toBe(409);
		allowed = true;
		expect(await revision(woken)).toBe(0);
	});

	it("cannot replace the frozen descriptor or re-ground from the browser", async () => {
		const { room, socket } = await setup();
		const replaced = await call(room, "initialize", {
			descriptor: { ...descriptor, repositoryId: "replacement" },
			files,
		});
		expect(replaced.status).toBe(409);
		await room.webSocketMessage(
			socket,
			encodeFrame({
				t: "canonical",
				id: 8,
				force: true,
				offer: {
					revision: 1,
					revisionId: "forged",
					files: [["client.js", "overwrite"]],
				},
			}),
		);
		expect(socket.of("error").at(-1)?.message).toContain("immutable base");
		expect(await revision(room)).toBe(0);
	});
});
