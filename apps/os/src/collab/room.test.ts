// @vitest-environment node
import { describe, expect, it, vi } from "vite-plus/test";
import { CollabRoom } from "./room";
import { COLLAB_ACCESS_CHECK_MS } from "./collab-room-auth";
import type { CollabRoomState, CollabSocket } from "./collab-access";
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
import { WORKSPACE_ROOM_OUTPUT_REVISION_PATH } from "@tedix/api-contract/utils/workspace-room";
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

class FakeSocket implements CollabSocket {
	attachment: unknown = null;
	frames: CollabServerFrame[] = [];
	send(data: ArrayBuffer | Uint8Array | string) {
		if (typeof data !== "string") return;
		const frame = parseServerFrame(data);
		if (frame) this.frames.push(frame);
	}
	close() {}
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

type FakeRoomState = CollabRoomState & {
	values: Map<string, unknown>;
	/**
	 * Park the next `storage.get(key)`. `entered` resolves once that read is actually in flight and
	 * `release` lets it finish, so a test can land a whole write between the two — which is the only
	 * way to prove the base handshake reads ONE instant rather than three.
	 */
	holdNextGet: (key: string) => { entered: Promise<void>; release: () => void };
};

function state(sockets: FakeSocket[]): FakeRoomState {
	const values = new Map<string, unknown>();
	const holds = new Map<string, { entered: () => void; gate: Promise<void> }>();
	return {
		values,
		holdNextGet: (key: string) => {
			let release = (): void => {};
			let entered = (): void => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const reached = new Promise<void>((resolve) => {
				entered = resolve;
			});
			holds.set(key, { entered, gate });
			return { entered: reached, release };
		},
		storage: {
			get: async <T>(key: string) => {
				const hold = holds.get(key);
				if (hold !== undefined) {
					holds.delete(key);
					hold.entered();
					await hold.gate;
				}
				return values.get(key) as T | undefined;
			},
			list: async <T>({ prefix }: { prefix: string }) => {
				const hold = holds.get(prefix);
				if (hold !== undefined) {
					holds.delete(prefix);
					hold.entered();
					await hold.gate;
				}
				const matched = new Map<string, T>();
				for (const [key, value] of [...values].sort(([a], [b]) =>
					a < b ? -1 : a > b ? 1 : 0,
				)) {
					if (key.startsWith(prefix)) matched.set(key, value as T);
				}
				return matched;
			},
			put: async (key, value) => {
				if (JSON.stringify(value).length * 2 > 2 * 1024 * 1024) {
					throw new Error("SQLite value exceeds 2 MiB");
				}
				values.set(key, value);
			},
			delete: async (key) => void values.delete(key),
		},
		acceptWebSocket: (ws) => {
			sockets.push(ws as FakeSocket);
		},
		getWebSockets: () => sockets,
	};
}

function upgrade(presence: CollabVerifiedIdentity | null) {
	return new Request("https://collab.internal/", {
		headers: {
			Upgrade: "websocket",
			...(presence
				? { [COLLAB_PRESENCE_HEADER]: JSON.stringify(presence) }
				: {}),
		},
	});
}

/**
 * `WebSocketPair` is a Workers global. The room only needs a pair of objects it
 * can accept and attach to, so the fake supplies exactly that.
 */
function withWebSocketPair(make: () => FakeSocket[]): () => void {
	const globals = globalThis as {
		WebSocketPair?: unknown;
	};
	const previous = globals.WebSocketPair;
	globals.WebSocketPair = function WebSocketPairFake(this: unknown) {
		const [client, server] = make();
		return { 0: client, 1: server } as never;
	};
	return () => {
		globals.WebSocketPair = previous;
	};
}

async function connect(
	room: CollabRoom,
	sockets: FakeSocket[],
	presence: CollabVerifiedIdentity = identity,
): Promise<FakeSocket> {
	const server = new FakeSocket();
	Object.assign(server, { accept: () => {} });
	const restore = withWebSocketPair(() => [new FakeSocket(), server]);
	try {
		await room.fetch(upgrade(presence));
	} catch {
		// `new Response(null, {status: 101})` is a Workers-only construction and
		// throws under Node's undici. Everything the upgrade does — accepting the
		// socket, attaching the verified identity, sending `hello` and the roster —
		// has already happened by then, which is what these tests assert.
	} finally {
		restore();
	}
	return server;
}

/**
 * A canonical revision as a client offers it. Every handshake states WHICH revision its content
 * is: the room records it, and a commit's compare-and-swap is pinned to it rather than to whatever
 * the canonical store reports at the instant the user presses Commit.
 */
function offer(revision: number, text: string) {
	return {
		revision,
		revisionId: `rev-${revision}`,
		files: [[COLLAB_DOC_PATH, text]] as [string, string][],
	};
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

describe("CollabRoom upgrade", () => {
	it("refuses an upgrade without the Worker's verified presence envelope", async () => {
		const room = new CollabRoom(state([]));
		expect((await room.fetch(upgrade(null))).status).toBe(403);
	});
});

describe("CollabRoom internal POST body limits", () => {
	it.each([
		[WORKSPACE_ROOM_OUTPUT_REVISION_PATH, 10_000_000],
		["/__internal/app-draft", MAX_MESSAGE_BYTES + 1],
	])(
		"rejects oversized %s requests before reading the body",
		async (path, length) => {
			const room = new CollabRoom(state([]));
			const request = new Request(`https://collab.internal${path}`, {
				method: "POST",
				headers: { "Content-Length": String(length) },
				body: "{}",
			});

			expect((await room.fetch(request)).status).toBe(413);
			expect(request.bodyUsed).toBe(false);
		},
	);
});

describe("CollabRoom change stream", () => {
	it("logs a snapshot storage failure and sends only the file-open message", async () => {
		const sockets: FakeSocket[] = [];
		const roomState = state(sockets);
		const room = new CollabRoom(roomState);
		const socket = await connect(room, sockets);
		await room.webSocketMessage(socket, encodeFrame({ t: "base", id: 1 }));

		const storageError = new Error("Internal storage read failed");
		vi.spyOn(roomState.storage, "list").mockRejectedValueOnce(storageError);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const send = vi.spyOn(socket, "send");
		try {
			await room.webSocketMessage(socket, encodeFrame({ t: "base", id: 2 }));
			expect(send.mock.calls).toEqual([
				[
					encodeFrame({
						t: "error",
						id: 2,
						message: "This file could not be opened. Try again.",
					}),
				],
			]);
			expect(log).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					event: "collab_base_failed",
					exception: expect.objectContaining({ message: storageError.message }),
				}),
			);
		} finally {
			log.mockRestore();
		}
	});

	it("attributes a row to the socket's verified identity, never to the client's claim", async () => {
		const sockets: FakeSocket[] = [];
		const room = new CollabRoom(state(sockets));
		const socket = await connect(room, sockets, other);
		await room.webSocketMessage(
			socket,
			encodeFrame({ t: "base", id: 1, seed: offer(3, "hello") }),
		);
		await room.webSocketMessage(
			socket,
			encodeFrame({
				t: "submit",
				id: 2,
				submission: { ...submission(), clientId: "spoofed" },
			}),
		);
		expect(socket.of("row")[0]?.row.author).toEqual(other);
	});
});

describe("CollabRoom presence boundary", () => {
	it("overwrites spoofed identity and strips private fields before broadcast", async () => {
		const sockets: FakeSocket[] = [];
		const room = new CollabRoom(state(sockets));
		const first = await connect(room, sockets);
		const second = await connect(room, sockets, other);

		await room.webSocketMessage(
			first,
			encodeFrame({
				t: "presence",
				state: {
					user: { displayName: "Spoofed", email: "private@example.com" },
					location: { surface: "canvas", artifactKind: "output" },
					selection: { path: COLLAB_DOC_PATH, anchor: 2, head: 5 },
					token: "never broadcast",
				},
			}),
		);

		const peers = second.of("presence").at(-1)?.peers ?? [];
		expect(peers).toHaveLength(1);
		expect(peers[0]?.[1]).toEqual({
			user: identity,
			location: { surface: "canvas", artifactKind: "output" },
			selection: { path: COLLAB_DOC_PATH, anchor: 2, head: 5 },
		});
		expect(JSON.stringify(peers)).not.toContain("private@example.com");
		expect(JSON.stringify(peers)).not.toContain("token");
	});
});

describe("live workspace access", () => {
	it("logs a live join storage failure without exposing it on the socket", async () => {
		const socket = new FakeSocket();
		socket.serializeAttachment({
			peerId: 1,
			identity,
			access: { workspaceId: "workspace-1", userId: "guest" },
		});
		const roomState = state([socket]);
		const room = new CollabRoom(roomState, {
			API_SERVICE: {
				fetch: async () => Response.json({ roles: { guest: "use" } }),
			},
		});
		const storageError = new Error("Internal live storage read failed");
		vi.spyOn(roomState.storage, "list").mockRejectedValueOnce(storageError);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await room.webSocketMessage(
				socket,
				encodeFrame({
					t: "live.join",
					id: 1,
					outputId: "00000000-0000-0000-0000-000000000001",
					offer: { revision: 0, revisionId: null, nodes: [] },
				}),
			);
			expect(socket.frames).toEqual([
				{
					t: "error",
					id: 1,
					message: "This file could not be opened. Try again.",
				},
			]);
			expect(log).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					event: "collab_live_join_failed",
					exception: expect.objectContaining({ message: storageError.message }),
				}),
			);
		} finally {
			log.mockRestore();
		}
	});

	it("arms a durable check on open and keeps a reconnected use presence session until removal", async () => {
		const socket = new FakeSocket();
		const roomState = state([]);
		roomState.storage.getAlarm = async () => null;
		roomState.storage.setAlarm = vi.fn(async () => {});
		let role: string | null = "use";
		const env = {
			API_SERVICE: {
				fetch: async () => Response.json({ roles: { guest: role } }),
			},
		};
		const headers = new Headers(upgrade(identity).headers);
		headers.set(
			"X-Tedix-Collab-Access",
			JSON.stringify({
				workspaceId: "workspace-1",
				userId: "guest",
				role: "use",
			}),
		);
		const openedAt = Date.now();
		const restore = withWebSocketPair(() => [new FakeSocket(), socket]);
		try {
			await new CollabRoom(roomState, env)
				.fetch(new Request("https://collab.internal/", { headers }))
				.catch(() => {});
		} finally {
			restore();
		}
		expect(socket.of("hello")).toHaveLength(1);
		expect(roomState.storage.setAlarm).toHaveBeenCalledOnce();
		const firstCheck = vi.mocked(roomState.storage.setAlarm).mock.calls[0]![0];
		expect(firstCheck).toBeGreaterThanOrEqual(openedAt + 30_000);
		expect(firstCheck).toBeLessThanOrEqual(Date.now() + 60_000);
		const close = vi.spyOn(socket, "close");
		const checkedAt = Date.now();
		await new CollabRoom(roomState, env).alarm();
		expect(close).not.toHaveBeenCalled();
		const nextCheck = vi.mocked(roomState.storage.setAlarm).mock.calls[1]![0];
		expect(nextCheck).toBeGreaterThanOrEqual(checkedAt + 30_000);
		expect(nextCheck).toBeLessThanOrEqual(Date.now() + 60_000);
		role = null;
		await new CollabRoom(roomState, env).alarm();
		expect(close).toHaveBeenCalledWith(
			4003,
			"Workspace access changed; reconnect.",
		);
	});
	it.each([null, "use", "unavailable"])(
		"cuts %s peers after hibernation and keeps the owner connected",
		async (role) => {
			const removed = new FakeSocket();
			const owner = new FakeSocket();
			removed.serializeAttachment({
				peerId: 1,
				identity,
				access: { workspaceId: "workspace-1", userId: "guest" },
			});
			owner.serializeAttachment({
				peerId: 2,
				identity: other,
				access: { workspaceId: "workspace-1", userId: "owner" },
			});
			const cut = vi.spyOn(removed, "close");
			const ownerCut = vi.spyOn(owner, "close");
			const roomState = state([removed, owner]);
			roomState.storage.getAlarm = async () => null;
			roomState.storage.setAlarm = vi.fn(async () => {});
			const requests: Request[] = [];
			const env = {
				API_SERVICE: {
					fetch: async (request: Request) => {
						requests.push(request);
						return role === "unavailable"
							? new Response(null, { status: 503 })
							: Response.json({ roles: { guest: role, owner: "build" } });
					},
				},
			};
			// Constructing a fresh room uses only the durable socket attachments.
			await new CollabRoom(roomState, env).alarm();
			expect(cut).toHaveBeenCalledWith(
				4003,
				"Workspace access changed; reconnect.",
			);
			expect(ownerCut).toHaveBeenCalledTimes(role === "unavailable" ? 1 : 0);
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
			if (role !== "unavailable") {
				expect(owner.frames.at(-1)).toMatchObject({ t: "presence", peers: [] });
				expect(roomState.storage.setAlarm).toHaveBeenCalledOnce();
				const next = vi.mocked(roomState.storage.setAlarm).mock.calls[0]![0];
				expect(next).toBeLessThanOrEqual(Date.now() + COLLAB_ACCESS_CHECK_MS);
			} else expect(roomState.storage.setAlarm).not.toHaveBeenCalled();
		},
	);
});

describe("proposal room revalidation", () => {
	it("retains the exact proposal and base across hibernation and cuts a closed scope", async () => {
		const socket = new FakeSocket();
		const appDraft = {
			gadgetId: "app",
			proposalId: "proposal",
			baseRevisionId: "base",
		};
		socket.serializeAttachment({
			peerId: 1,
			identity,
			access: {
				workspaceId: "workspace-1",
				userId: "builder",
				role: "build",
				appDraft,
			},
		});
		const roomState = state([socket]);
		roomState.storage.setAlarm = vi.fn(async () => {});
		const requests: Request[] = [];
		const env = {
			API_SERVICE: {
				fetch: async (request: Request) => {
					requests.push(request);
					return Response.json({ roles: {} });
				},
			},
		};
		const close = vi.spyOn(socket, "close");
		await new CollabRoom(roomState, env).alarm();
		expect(await requests[0]!.json()).toEqual({
			workspaceId: "workspace-1",
			userIds: ["builder"],
			appDraft,
		});
		expect(close).toHaveBeenCalledWith(
			4003,
			"Workspace access changed; reconnect.",
		);
	});
});

describe("Work repository candidates", () => {
	function descriptor(): RepositoryCandidateDescriptor {
		const scope = {
			organizationId: "org-example",
			workItemId: "11111111-1111-4111-8111-111111111111",
			attemptId: "22222222-2222-4222-8222-222222222222",
			admissionId: "33333333-3333-4333-8333-333333333333",
			baseRevision: "a".repeat(40),
			selectionDigest: "b".repeat(64),
		};
		return {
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
	}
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
		scope: RepositoryCandidateDescriptor,
		extra: Record<string, unknown> = {},
	) {
		return room.fetch(
			new Request("https://room/__internal/repository-candidate", {
				method: "POST",
				body: JSON.stringify({ operation, descriptor: scope, actor, ...extra }),
			}),
		);
	}
	function setup() {
		const sockets: FakeSocket[] = [];
		const roomState = state(sockets);
		roomState.storage.getAlarm = async () => null;
		roomState.storage.setAlarm = vi.fn(async () => {});
		const check = vi.fn(async () =>
			Response.json({
				allowed: true,
				expiresAt: new Date(Date.now() + 60000).toISOString(),
				roles: { owner: "build" },
			}),
		);
		const env = { API_SERVICE: { fetch: check } };
		return {
			sockets,
			roomState,
			env,
			check,
			room: new CollabRoom(roomState, env),
		};
	}
	async function initialize(
		room: CollabRoom,
		scope: RepositoryCandidateDescriptor,
	) {
		const response = await call(room, "initialize", scope, {
			files: { "client.js": "client", "server.js": "server" },
		});
		expect(response.status).toBe(200);
		return (await response.json()) as RepositoryCandidateState;
	}
	function peer(scope: RepositoryCandidateDescriptor) {
		const socket = new FakeSocket();
		socket.close = vi.fn();
		socket.serializeAttachment({
			peerId: 7,
			identity,
			repositoryAccess: { descriptor: scope, userId: "owner" },
		});
		return socket;
	}
	it.each([
		[["outside", { set: "x" }]],
		[["client.js", { remove: true }]],
		[["client.js", { set: "replacement" }]],
	])(
		"refuses non-edit operations and never advances the candidate",
		async (change) => {
			const h = setup(),
				scope = descriptor();
			await initialize(h.room, scope);
			const response = await call(h.room, "submit", scope, {
				submission: submission({
					change: [change] as CodeChangeSubmission["change"],
				}),
			});
			expect(response.status).toBe(409);
			const saved = (await (
				await call(h.room, "read", scope)
			).json()) as RepositoryCandidateState;
			expect(saved.snapshot.position.revision).toBe(0);
		},
	);

	it("closes revoked peers after hibernation before accepting another mutation", async () => {
		const h = setup(),
			scope = descriptor();
		await initialize(h.room, scope);
		const socket = peer(scope);
		h.sockets.push(socket);
		h.check.mockImplementation(async () =>
			Response.json({ allowed: false, roles: {}, expiresAt: null }),
		);
		const woken = new CollabRoom(h.roomState, h.env);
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
		expect((await call(woken, "read", scope)).status).toBe(409);
		h.check.mockImplementation(async () =>
			Response.json({
				allowed: true,
				expiresAt: new Date(Date.now() + 60000).toISOString(),
				roles: { owner: "build" },
			}),
		);
		const saved = (await (
			await call(woken, "read", scope)
		).json()) as RepositoryCandidateState;
		expect(saved.snapshot.position.revision).toBe(0);
	});
	it("cannot replace the frozen descriptor or re-ground from the browser", async () => {
		const h = setup(),
			scope = descriptor();
		await initialize(h.room, scope);
		expect(
			(
				await call(
					h.room,
					"initialize",
					{ ...scope, repositoryId: "replacement" },
					{ files: { "client.js": "client", "server.js": "server" } },
				)
			).status,
		).toBe(409);
		const socket = peer(scope);
		h.sockets.push(socket);
		await h.room.webSocketMessage(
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
		expect(
			(
				(await (
					await call(h.room, "read", scope)
				).json()) as RepositoryCandidateState
			).snapshot.position.revision,
		).toBe(0);
	});
});
