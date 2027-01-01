/**
 * Who may join a collaboration room and keep editing in it: the WebSocket
 * upgrade, the durable access-check alarm, and per-file permission checks
 * asked of `apps/api`.
 */
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { WORKSPACE_SESSION_ACCESS_PATH } from "@tedix/api-contract/utils/workspace-room";
import {
	serviceBindingFetch,
	type FetcherLike,
} from "@tedix/api-client/internal";
import { COLLAB_PRESENCE_HEADER, parseCollabPresenceHeader } from "./presence";
import {
	type CollabSocket,
	type DocumentRoomScope,
	type TaskRoomScope,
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
	const groups = new Map<
		string,
		{ access: NonNullable<SocketAttachment["access"]>; sockets: CollabSocket[] }
	>();
	for (const ws of room.state.getWebSockets()) {
		const { identity, access } = readAttachment(ws);
		if (!identity || !access) continue;
		const key = JSON.stringify([
			access.workspaceId,
			access.appDraft,
			access.document,
			access.task,
		]);
		const group = groups.get(key) ?? { access, sockets: [] };
		group.sockets.push(ws);
		groups.set(key, group);
	}
	await Promise.all(
		[...groups.values()].map(async ({ access, sockets }) => {
			const userIds = [
				...new Set(sockets.map((ws) => readAttachment(ws).access!.userId)),
			];
			const roles: Record<string, unknown> = {};
			try {
				if (!room.env.API_SERVICE) throw new Error("API_SERVICE unavailable");
				for (let start = 0; start < userIds.length; start += 32) {
					const result = await readSessionAccess(room.env.API_SERVICE, {
						userIds: userIds.slice(start, start + 32),
						...(access.task
							? { task: access.task }
							: {
									workspaceId: access.workspaceId,
									appDraft: access.appDraft,
									document: access.document,
								}),
					});
					Object.assign(roles, result.roles);
				}
			} catch {
				// A room cannot keep its authority when revalidation is unavailable.
			}
			for (const ws of sockets) {
				const socketAccess = readAttachment(ws).access;
				if (
					!socketAccess ||
					roles[socketAccess.userId] === (socketAccess.role ?? "build")
				)
					continue;
				closeChangedAccess(room, ws);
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

export function closeChangedAccess(
	room: CollabRoomContext,
	ws: CollabSocket,
): void {
	const { peerId, access } = readAttachment(ws);
	ws.serializeAttachment({ peerId, identity: null });
	room.presence.delete(peerId);
	if (access?.document)
		room.liveEditors.delete(`${access.userId}\n${access.document.outputId}`);
	ws.close(
		4003,
		access?.task
			? "Task edit access changed; reconnect."
			: access?.document
				? "Document edit access changed; reconnect."
				: "Workspace access changed; reconnect.",
	);
}

export async function readSessionAccess(
	api: FetcherLike,
	scope: {
		userIds: string[];
		includeNames?: boolean;
	} & (
		| { task: TaskRoomScope }
		| {
				workspaceId: string;
				appDraft?: NonNullable<SocketAttachment["access"]>["appDraft"];
				outputId?: string;
				document?: DocumentRoomScope;
		  }
	),
) {
	const response = await serviceBindingFetch(api)(
		`https://api${WORKSPACE_SESSION_ACCESS_PATH}`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(scope),
			signal: AbortSignal.timeout(5_000),
		},
	);
	if (!response.ok) throw new Error(`Access check answered ${response.status}`);
	const result = asRecord(await response.json());
	return {
		roles: asRecord(result?.roles) ?? {},
		names: asRecord(result?.names) ?? {},
	};
}

/** Check the socket's access to the exact file, under its admitted scope. */
export async function outputRole(
	room: CollabRoomContext,
	access: NonNullable<SocketAttachment["access"]>,
	outputId: string,
): Promise<"use" | "build" | null> {
	if (
		!room.env.API_SERVICE ||
		(access.document && access.document.outputId !== outputId)
	)
		return null;
	try {
		const { roles } = await readSessionAccess(room.env.API_SERVICE, {
			workspaceId: access.workspaceId,
			userIds: [access.userId],
			...(access.document ? { document: access.document } : { outputId }),
		});
		const role = roles[access.userId];
		return role === "build" || (role === "use" && !access.document)
			? role
			: null;
	} catch {
		return null;
	}
}
