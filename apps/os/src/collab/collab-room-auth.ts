/**
 * Who may join a collaboration room and keep editing in it: the WebSocket
 * upgrade, the durable access-check alarm, and per-file permission checks
 * asked of `apps/api`.
 */
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { serviceBindingFetch } from "@tedix/api-client/internal";
import { COLLAB_PRESENCE_HEADER, parseCollabPresenceHeader } from "./presence";
import {
	type CollabSocket,
	parseAccess,
	parseRepositoryAccess,
	readAttachment,
	type SocketAttachment,
} from "./collab-access";
import {
	broadcastPresence,
	type CollabRoomContext,
	forgetSilent,
	send,
} from "./collab-room-presence";

interface AcceptableSocket extends CollabSocket {
	accept(): void;
}

type WebSocketPairCtor = new () => { 0: AcceptableSocket; 1: AcceptableSocket };

export const COLLAB_ACCESS_CHECK_MS = 45_000;

/** Every open tab of every person counts. */
const MAX_SOCKETS = 64;
/** A browser lets a tab in the background speak only once a minute. */
const SILENT_MS = 180_000;
/** In a full room someone else needs the place sooner. */
const SILENT_WHEN_FULL_MS = 100_000;
/** 1013 = "try again later": the room is over its concurrency cap. */
const CLOSE_ROOM_FULL = 1013;

export async function upgrade(
	room: CollabRoomContext,
	request: Request,
): Promise<Response> {
	if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
		return new Response("Expected a WebSocket upgrade.\n", {
			status: 426,
			headers: { Upgrade: "websocket" },
		});
	}
	const identity = parseCollabPresenceHeader(
		request.headers.get(COLLAB_PRESENCE_HEADER),
	);
	if (!identity) {
		return new Response("Verified collaboration identity required.\n", {
			status: 403,
		});
	}
	const Pair = (globalThis as { WebSocketPair?: WebSocketPairCtor })
		.WebSocketPair;
	if (!Pair) {
		return new Response("WebSockets are unavailable on this runtime.\n", {
			status: 500,
		});
	}
	const { 0: client, 1: server } = new Pair();

	const full = () =>
		room.state.getWebSockets().filter((ws) => readAttachment(ws).identity)
			.length >= MAX_SOCKETS;
	if (full()) forgetSilent(room, SILENT_WHEN_FULL_MS);
	if (full()) {
		// Accept outside the hibernation set purely to deliver the close code.
		server.accept();
		server.close(CLOSE_ROOM_FULL, "Room is at capacity; try again later.");
		return new Response(null, {
			status: 101,
			webSocket: client,
		} as ResponseInit);
	}

	const peerId = nextPeerId(room);
	const access = parseAccess(
		JSON.parse(request.headers.get("X-Tedix-Collab-Access") ?? "null"),
	);
	const repositoryAccess = parseRepositoryAccess(
		JSON.parse(
			request.headers.get("X-Tedix-Repository-Candidate-Access") ?? "null",
		),
	);
	if (room.repositoryCandidate.descriptor || repositoryAccess) {
		if (
			access ||
			!repositoryAccess ||
			!room.repositoryCandidate.matches(repositoryAccess.descriptor)
		)
			return new Response(null, { status: 403 });
		const roles = await room.repositoryCandidate.access([
			repositoryAccess.userId,
		]);
		if (roles[repositoryAccess.userId] !== "build")
			return new Response(null, { status: 403 });
	}
	if (
		(access || repositoryAccess) &&
		(!room.env.API_SERVICE || !room.state.storage.setAlarm)
	) {
		return new Response("Access revalidation unavailable.\n", {
			status: 503,
		});
	}
	room.state.acceptWebSocket(server);
	server.serializeAttachment({
		peerId,
		identity,
		access,
		repositoryAccess,
		heardAt: Date.now(),
	} satisfies SocketAttachment);
	if (access || repositoryAccess) await scheduleAccessCheck(room);
	send(server, { t: "hello", peerId });
	if (room.presence.size > 0) {
		send(server, { t: "presence", peers: [...room.presence] });
	}

	return new Response(null, {
		status: 101,
		webSocket: client,
	} as ResponseInit);
}

async function scheduleAccessCheck(room: CollabRoomContext): Promise<void> {
	if ((await room.state.storage.getAlarm?.()) != null) return;
	await room.state.storage.setAlarm?.(Date.now() + COLLAB_ACCESS_CHECK_MS);
}

/** Alarms and attachments survive hibernation; no credential is retained. */
export async function checkAccess(room: CollabRoomContext): Promise<void> {
	await room.repositoryCandidate.load();
	forgetSilent(room, SILENT_MS);
	await revalidateRepositorySockets(room);
	const groups = new Map<string, { ws: CollabSocket; userId: string }[]>();
	for (const ws of room.state.getWebSockets()) {
		const { identity, access } = readAttachment(ws);
		if (!identity || !access) continue;
		const peers = groups.get(access.workspaceId) ?? [];
		peers.push({ ws, userId: access.userId });
		groups.set(access.workspaceId, peers);
	}
	await Promise.all(
		[...groups].map(async ([workspaceId, peers]) => {
			let roles: Record<string, unknown> = {};
			try {
				if (!room.env.API_SERVICE) throw new Error("API_SERVICE unavailable");
				const response = await serviceBindingFetch(room.env.API_SERVICE)(
					"https://api/__internal/workspace-session-access",
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							workspaceId,
							...(readAttachment(peers[0]!.ws).access?.appDraft
								? { appDraft: readAttachment(peers[0]!.ws).access!.appDraft }
								: {}),
							userIds: [...new Set(peers.map(({ userId }) => userId))],
						}),
						signal: AbortSignal.timeout(5_000),
					},
				);
				if (!response.ok)
					throw new Error(`Access check answered ${response.status}`);
				roles = asRecord(asRecord(await response.json())?.roles) ?? {};
			} catch {
				// A room cannot keep its authority when revalidation is unavailable.
			}
			for (const { ws, userId } of peers) {
				if (roles[userId] === (readAttachment(ws).access?.role ?? "build"))
					continue;
				const { peerId } = readAttachment(ws);
				ws.serializeAttachment({ peerId, identity: null });
				room.presence.delete(peerId);
				ws.close(4003, "Workspace access changed; reconnect.");
			}
		}),
	);
	broadcastPresence(room);
	if (
		room.state
			.getWebSockets()
			.some(
				(ws) =>
					readAttachment(ws).access || readAttachment(ws).repositoryAccess,
			)
	) {
		await scheduleAccessCheck(room);
	}
}

export async function revalidateRepositorySockets(
	room: CollabRoomContext,
): Promise<void> {
	const peers = room.state
		.getWebSockets()
		.map((ws) => ({ ws, attachment: readAttachment(ws) }))
		.filter(
			({ attachment }) => attachment.identity && attachment.repositoryAccess,
		);
	if (peers.length === 0) return;
	const roles = await room.repositoryCandidate.access([
		...new Set(
			peers.map(({ attachment }) => attachment.repositoryAccess!.userId),
		),
	]);
	for (const { ws, attachment } of peers) {
		const access = attachment.repositoryAccess!;
		if (
			room.repositoryCandidate.matches(access.descriptor) &&
			roles[access.userId] === "build"
		)
			continue;
		ws.serializeAttachment({ peerId: attachment.peerId, identity: null });
		room.presence.delete(attachment.peerId);
		ws.close(4003, "Repository authority changed; keep a copy of your edits.");
	}
	broadcastPresence(room);
}

/**
 * A peer id names one socket for the life of that socket, and nothing else:
 * it is not an identity (`author.key` is), it is not durable across a
 * reconnect, and a client may not choose it. Drawn at random and re-drawn on
 * a collision with a live socket, so two peers can never share a roster row.
 */
function nextPeerId(room: CollabRoomContext): number {
	const taken = new Set(
		room.state.getWebSockets().map((ws) => readAttachment(ws).peerId),
	);
	for (;;) {
		const candidate = Math.floor(Math.random() * 2 ** 31) + 1;
		if (!taken.has(candidate)) return candidate;
	}
}

/**
 * The workspace's own read and edit check for one file, asked of the API
 * with the socket's verified user. `null` when the user may not open it, or
 * the file is not in this workspace.
 */
export async function outputRole(
	room: CollabRoomContext,
	access: NonNullable<SocketAttachment["access"]>,
	outputId: string,
): Promise<"use" | "build" | null> {
	if (!room.env.API_SERVICE) return null;
	try {
		const response = await serviceBindingFetch(room.env.API_SERVICE)(
			"https://api/__internal/workspace-session-access",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					workspaceId: access.workspaceId,
					userIds: [access.userId],
					outputId,
				}),
				signal: AbortSignal.timeout(5_000),
			},
		);
		if (!response.ok) return null;
		const roles = asRecord(asRecord(await response.json())?.roles);
		const role = roles?.[access.userId];
		return role === "use" || role === "build" ? role : null;
	} catch {
		return null;
	}
}
