/**
 * The room's live roster and frame fan-out, plus the state every `CollabRoom`
 * module shares.
 */
import type { FetcherLike } from "@tedix/api-client/internal";
import type { RepositoryCandidateRoom } from "./repository-candidate-room";
import type { OtAuthority } from "./ot/authority";
import type { CodeChangeRow } from "./ot/wire";
import type { LiveDocuments } from "./live-documents";
import { type CollabServerFrame, encodeFrame } from "./protocol";
import {
	type CollabVerifiedIdentity,
	sanitizeCollabPresenceState,
} from "./presence";
import {
	type CollabRoomState,
	type CollabSocket,
	readAttachment,
} from "./collab-access";

export interface CollabRoomContext {
	readonly state: CollabRoomState;
	readonly env: { API_SERVICE?: FetcherLike };
	readonly authority: OtAuthority;
	readonly repositoryCandidate: RepositoryCandidateRoom;
	/**
	 * The live roster: peer id -> sanitized presence state. Memory-only on
	 * purpose. Presence describes who is connected right now, so persisting it
	 * would mean persisting a claim that a wake cannot verify and a crash cannot
	 * retract; clients re-broadcast on an interval, so an emptied roster refills
	 * itself within one period.
	 */
	readonly presence: Map<number, Record<string, unknown>>;
	/** Live copies of the workspace's open documents. */
	readonly live: LiveDocuments;
	/** Recently confirmed edit permissions, keyed by user and file. */
	readonly liveEditors: Map<string, number>;
}

export function presenceFrame(
	room: CollabRoomContext,
	peerId: number,
	state: unknown,
	identity: CollabVerifiedIdentity,
): void {
	room.presence.set(peerId, sanitizeCollabPresenceState(state, identity));
	broadcastPresence(room);
}

export function forget(room: CollabRoomContext, ws: CollabSocket): void {
	const { peerId } = readAttachment(ws);
	if (room.presence.delete(peerId)) broadcastPresence(room, ws);
}

export function broadcastRow(
	room: CollabRoomContext,
	row: CodeChangeRow,
): void {
	// Every socket, the submitter's included: a client recognizes its own row
	// by the `submission` echo and retires the matching pending edit on it.
	// See the own-echo path in `./ot/client`.
	broadcast(room, { t: "row", row });
}

export function broadcastPresence(
	room: CollabRoomContext,
	exclude?: CollabSocket,
): void {
	broadcast(room, { t: "presence", peers: [...room.presence] }, exclude);
}

export function broadcast(
	room: CollabRoomContext,
	frame: CollabServerFrame,
	exclude?: CollabSocket,
): void {
	const payload = encodeFrame(frame);
	for (const ws of room.state.getWebSockets()) {
		if (ws === exclude) continue;
		if (!readAttachment(ws).identity) continue;
		try {
			ws.send(payload);
		} catch {
			// A socket torn down mid-broadcast; its close handler cleans up.
		}
	}
}

export function send(ws: CollabSocket, frame: CollabServerFrame): void {
	if (!readAttachment(ws).identity) return;
	try {
		ws.send(encodeFrame(frame));
	} catch {
		// Same: a dying socket is the close handler's problem, not this path's.
	}
}
