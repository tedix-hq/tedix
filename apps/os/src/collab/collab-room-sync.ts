/**
 * WebSocket sync for a collaboration room: the OT stream's handshakes and
 * submissions, and the live copies of a workspace's open files.
 */
import { createLogger } from "@tedix/worker-kit/logger";
import {
	type CollabClientFrame,
	type CollabLiveClientFrame,
	contentToFiles,
} from "./protocol";
import type { CollabVerifiedIdentity } from "./presence";
import {
	type CollabSocket,
	readAttachment,
	type SocketAttachment,
} from "./collab-access";
import { closeChangedAccess, outputRole } from "./collab-room-auth";
import {
	broadcast,
	broadcastLive,
	broadcastPresence,
	broadcastSaved,
	type CollabRoomContext,
	send,
	stampLive,
} from "./collab-room-presence";
import {
	LiveDocumentSuggestedError,
	LiveDocumentTooLargeError,
} from "./live-documents";

export {
	appDraftRequest,
	appStateRequest,
	outputRevisionRequest,
} from "./collab-room-requests";

const logger = createLogger({ component: "os.collab.room-sync" });
const FILE_OPEN_FAILED = "This file could not be opened. Try again.";

/** How long a confirmed edit permission is reused while someone keeps typing. */
export const LIVE_EDIT_ACCESS_REUSE_MS = 5_000;

type CollabDocumentFrame = Exclude<
	CollabClientFrame,
	CollabLiveClientFrame | { t: "presence" }
>;

export async function documentFrame(
	room: CollabRoomContext,
	ws: CollabSocket,
	frame: CollabDocumentFrame,
	identity: CollabVerifiedIdentity,
	repositoryAccess: SocketAttachment["repositoryAccess"],
): Promise<void> {
	if (frame.t === "base") {
		try {
			if (frame.seed && !repositoryAccess) {
				await room.authority.seed(new Map(frame.seed.files), {
					revision: frame.seed.revision,
					revisionId: frame.seed.revisionId,
				});
			}
			// One snapshot, not three reads. `head()`, `content()` and `canonical()`
			// each resolve separately -- `content()` on a storage read -- so an
			// answer assembled from all three can describe three different
			// instants and hand a joining client a base whose stamp does not name
			// its bytes. `snapshot()` takes the position, the content and the
			// grounding in one synchronous continuation.
			const snapshot = await room.authority.snapshot();
			send(ws, {
				t: "base",
				id: frame.id,
				generation: snapshot.position.generation,
				revision: snapshot.position.revision,
				files: contentToFiles(snapshot.content),
				canonical: snapshot.canonical,
			});
		} catch (error) {
			logger.error("Could not open collaboration base", {
				event: "collab_base_failed",
				error,
			});
			send(ws, {
				t: "error",
				id: frame.id,
				message: FILE_OPEN_FAILED,
			});
		}
		return;
	}
	if (frame.t === "canonical") {
		// The authority owns the decision — unedited rooms carry forward, edited
		// ones are refused until the user forces it — and expresses an adoption
		// as one server-authored row, which reaches every socket through the
		// ordinary `broadcastRow` path.
		const result = await room.authority.adoptCanonical({
			canonical: {
				revision: frame.offer.revision,
				revisionId: frame.offer.revisionId,
			},
			files: new Map(frame.offer.files),
			author: identity,
			force: frame.force === true,
		});
		send(ws, {
			t: "canonicalResult",
			id: frame.id,
			outcome: result.ok ? result.effect : result.code,
			canonical: result.canonical,
		});
		// Every socket learns a moved grounding, or a peer keeps pinning its
		// commits to a canonical revision this room has left behind.
		if (result.ok && result.effect !== "current") {
			broadcast(room, { t: "canonical", canonical: result.canonical });
		}
		return;
	}
	if (frame.t === "ground") {
		// A claim about a commit this client just made: "the room's content at
		// this stream position became canonical revision N". The authority
		// verifies it against its own stream and refuses anything else, so a peer
		// cannot use it to relabel a colleague's unsaved edits as committed. See
		// `OtAuthority.groundCanonical`.
		const result = await room.authority.groundCanonical({
			canonical: {
				revision: frame.offer.revision,
				revisionId: frame.offer.revisionId,
			},
			files: new Map(frame.offer.files),
			at: frame.at,
		});
		send(ws, {
			t: "canonicalResult",
			id: frame.id,
			outcome: result.ok ? result.effect : result.code,
			canonical: result.canonical,
		});
		// The same broadcast an adoption sends, for the same reason: a grounding
		// that moved the stamp must reach every socket, or a peer keeps pinning
		// its commits to a canonical revision this room has left behind.
		if (result.ok && result.effect !== "current") {
			broadcast(room, { t: "canonical", canonical: result.canonical });
		}
		return;
	}
	// A submission. The authority owns validation, ordering, and the
	// broadcast; the room only supplies the transport-verified author, which
	// is never anything the client asserted.
	if (repositoryAccess) {
		const message = room.repositoryCandidate.submissionError(frame.submission);
		if (message) {
			send(ws, { t: "error", id: frame.id, message });
			return;
		}
	}
	const result = await room.authority.submit(frame.submission, identity);
	send(ws, { t: "result", id: frame.id, result });
}

/** Stop following a file this socket may no longer read or edit. */
function liveRevoked(
	ws: CollabSocket,
	frame: CollabLiveClientFrame,
	message: string,
): void {
	const { outputId } = frame;
	const attachment = readAttachment(ws);
	ws.serializeAttachment({
		...attachment,
		live: (attachment.live ?? []).filter((id) => id !== outputId),
	} satisfies SocketAttachment);
	send(ws, { t: "live.closed", outputId, message });
	// Answer the request too: a save waits for the join it is part of.
	if ("id" in frame) send(ws, { t: "error", id: frame.id, message });
}

export async function liveFrame(
	room: CollabRoomContext,
	ws: CollabSocket,
	frame: CollabLiveClientFrame,
) {
	const attachment = readAttachment(ws);
	const { access, identity } = attachment;
	if (access?.document && access.document.outputId !== frame.outputId) {
		if ("id" in frame)
			send(ws, {
				t: "error",
				id: frame.id,
				message: "Only this document can be opened.",
			});
		return;
	}
	const following = attachment.live?.includes(frame.outputId) ?? false;
	if (frame.t === "live.leave") {
		if (following)
			ws.serializeAttachment({
				...attachment,
				live: attachment.live!.filter((id) => id !== frame.outputId),
			} satisfies SocketAttachment);
		return;
	}
	if (!access || !identity) {
		liveRevoked(ws, frame, "Live editing needs a signed-in workspace member.");
		return;
	}
	const author = identity.key;
	if (frame.t === "live.join") {
		// Following a file needs the same read access as opening it.
		const role = await outputRole(room, access, frame.outputId);
		if (!readAttachment(ws).identity) return;
		if (!role) {
			if (access.document) {
				closeChangedAccess(room, ws);
				broadcastPresence(room);
			} else liveRevoked(ws, frame, "You cannot open this file.");
			return;
		}
		try {
			const { view, taken, moved } = await room.live.join(
				frame.outputId,
				frame.offer,
				frame.at,
			);
			// Those here already hear what the offered file added; the newcomer
			// has it in its copy.
			if (taken)
				broadcastLive(room, frame.outputId, {
					t: "live.steps",
					outputId: frame.outputId,
					...taken,
				});
			if (moved) broadcastSaved(room, frame.outputId, view);
			const current = readAttachment(ws);
			if (!current.identity) return;
			if (!current.live?.includes(frame.outputId))
				ws.serializeAttachment({
					...current,
					live: [...(current.live ?? []), frame.outputId].slice(-16),
				} satisfies SocketAttachment);
			send(ws, {
				t: "live.state",
				id: frame.id,
				outputId: frame.outputId,
				view: {
					...view,
					you: {
						by: author,
						name: access.suggestionAuthorName ?? identity.displayName,
					},
				},
			});
		} catch (error) {
			if (
				error instanceof LiveDocumentTooLargeError ||
				error instanceof LiveDocumentSuggestedError
			) {
				send(ws, { t: "error", id: frame.id, message: error.message });
				return;
			}
			logger.error("Could not join live collaboration", {
				event: "collab_live_join_failed",
				error,
			});
			send(ws, {
				t: "error",
				id: frame.id,
				message: FILE_OPEN_FAILED,
			});
		}
		return;
	}
	if (!following) {
		// A tab that is only just back, and has not joined again yet: it does when
		// told this failed. A save it reports is known here without it.
		if ("id" in frame)
			send(ws, {
				t: "error",
				id: frame.id,
				message: "Open the file again to edit it.",
			});
		return;
	}
	// Every change needs edit access. A permission confirmed moments ago is
	// reused while someone types; a revoked one ends the subscription.
	const key = `${access.userId}\n${frame.outputId}`;
	const confirmed = room.liveEditors.get(key) ?? 0;
	if (Date.now() - confirmed > LIVE_EDIT_ACCESS_REUSE_MS) {
		const role = await outputRole(room, access, frame.outputId);
		if (!readAttachment(ws).identity) return;
		if (role !== "build") {
			if (access.document) {
				closeChangedAccess(room, ws);
				broadcastPresence(room);
				return;
			}
			room.liveEditors.delete(key);
			// Someone who may still read the file keeps following it.
			if (!role) liveRevoked(ws, frame, "You cannot open this file.");
			else if (frame.t === "live.steps" || frame.t === "live.saved")
				send(ws, {
					t: "error",
					id: frame.id,
					message: "You can no longer edit this file.",
				});
			return;
		}
		room.liveEditors.set(key, Date.now());
	}
	if (frame.t === "live.stamp") {
		await stampLive(room, frame.outputId, frame);
		return;
	}
	const { outputId } = frame;
	const answer = await (frame.t === "live.saved"
		? room.live.takeSaved(outputId, frame).then(
				(saved) =>
					saved && {
						ok: true,
						version: saved.doc.version,
						row: saved.taken,
						saved: saved.moved ? saved.doc : null,
					},
			)
		: room.live.apply(outputId, frame, attachment.peerId, Date.now()));
	if (!answer) {
		// The steps belong to another copy: the tab joins again.
		send(ws, { t: "error", id: frame.id, message: FILE_OPEN_FAILED });
		return;
	}
	// The sender hears its own steps like everyone else: that is what puts
	// them in order with the others'.
	if (answer.row)
		broadcastLive(room, outputId, { t: "live.steps", outputId, ...answer.row });
	if ("saved" in answer && answer.saved)
		broadcastSaved(room, outputId, answer.saved);
	send(ws, {
		t: "live.result",
		id: frame.id,
		outputId,
		ok: answer.ok,
		version: answer.version,
	});
}
