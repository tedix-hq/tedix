/**
 * The room's live roster and frame fan-out, plus the state every `CollabRoom`
 * module shares.
 */
import type { FetcherLike } from "@tedix/api-client/internal";
import type { RepositoryCandidateRoom } from "./repository-candidate-room";
import type { OtAuthority } from "./ot/authority";
import type { CodeChangeRow } from "./ot/wire";
import type { LiveView } from "./live-document";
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
	ws: CollabSocket,
	peerId: number,
	state: unknown,
	identity: CollabVerifiedIdentity,
): void {
	const next = sanitizeCollabPresenceState(state, identity);
	const document = readAttachment(ws).access?.document;
	if (document) {
		delete next.location;
		const selection = next.selection as
			| { path: string; space?: string }
			| undefined;
		if (
			selection?.path !== `place:${document.outputId}:text` ||
			selection.space !== "rich-text"
		)
			delete next.selection;
	}
	const known = room.presence.get(peerId);
	room.presence.set(peerId, next);
	// Most reports only say "still here". The tab needs its answer, but telling
	// everyone would grow with the square of the open tabs.
	if (known && JSON.stringify(known) === JSON.stringify(next))
		send(ws, { t: "presence", peers: [...room.presence] });
	else broadcastPresence(room);
}

export function forget(room: CollabRoomContext, ws: CollabSocket): void {
	const { peerId } = readAttachment(ws);
	if (room.presence.delete(peerId)) broadcastPresence(room, ws);
}

/** How exactly the room knows when it last heard from a tab. */
const HEARD_MS = 30_000;

/** Every open tab reports in every 15 seconds; see `forgetSilent`. */
export function noteHeard(ws: CollabSocket, now = Date.now()): void {
	const attachment = readAttachment(ws);
	if (now - (attachment.heardAt ?? 0) >= HEARD_MS)
		ws.serializeAttachment({ ...attachment, heardAt: now });
}

/**
 * Let go of tabs not heard from for `ms`. A laptop that lost its network never
 * says goodbye: its connection would count, and its person show, for good. A
 * tab that was only asleep connects again when it wakes.
 */
export function forgetSilent(
	room: CollabRoomContext,
	ms: number,
	now = Date.now(),
): void {
	for (const ws of room.state.getWebSockets()) {
		const { peerId, identity, heardAt } = readAttachment(ws);
		if (!identity) continue;
		if (heardAt === undefined) noteHeard(ws, now);
		else if (now - heardAt > ms) {
			ws.serializeAttachment({ peerId, identity: null });
			room.presence.delete(peerId);
			ws.close(4008, "Not heard from for a while; reconnect.");
		}
	}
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
		const { access, identity } = readAttachment(ws);
		if (!identity) continue;
		if (
			access?.document &&
			frame.t !== "presence" &&
			(!("outputId" in frame) || frame.outputId !== access.document.outputId)
		)
			continue;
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

/** The sockets following a file. */
function followers(room: CollabRoomContext, outputId: string): CollabSocket[] {
	return room.state.getWebSockets().filter((ws) => {
		const { identity, live } = readAttachment(ws);
		return !!identity && !!live?.includes(outputId);
	});
}

/** Only sockets following the file hear about it. */
export function broadcastLive(
	room: CollabRoomContext,
	outputId: string,
	frame: CollabServerFrame,
): void {
	const payload = encodeFrame(frame);
	for (const ws of followers(room, outputId)) {
		try {
			ws.send(payload);
		} catch {
			// A dying socket; its close handler cleans up.
		}
	}
}

/** Say that `revision` was saved without the room, asking one editor to bring it in. */
export function announceOutside(
	room: CollabRoomContext,
	outputId: string,
	revision: number,
): void {
	const all = followers(room, outputId);
	const chosen = all.find((ws) => readAttachment(ws).access?.role === "build");
	for (const ws of all)
		send(ws, {
			t: "live.outside",
			outputId,
			revision,
			yours: ws === chosen,
		});
}

/** Record that `revision` holds the room's copy up to `seq`, and tell its followers. */
export async function stampLive(
	room: CollabRoomContext,
	outputId: string,
	saved: { revision: number; revisionId: string; seq: number },
	source: "api" | "tab" = "tab",
): Promise<void> {
	const doc = await room.live.stamp(outputId, saved, source);
	if (doc) broadcastSaved(room, outputId, doc);
}

/** Tell a file's followers which saved revision the room's copy holds. */
export function broadcastSaved(
	room: CollabRoomContext,
	outputId: string,
	doc: Pick<LiveView, "revision" | "revisionId" | "savedVersion" | "version">,
): void {
	broadcastLive(room, outputId, {
		t: "live.stamp",
		outputId,
		revision: doc.revision,
		revisionId: doc.revisionId,
		savedSeq: doc.savedVersion,
		version: doc.version,
	});
}
