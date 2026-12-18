/**
 * Document sync for a collaboration room: the OT stream's handshakes and
 * submissions, app-draft writes, output revision notices, and the live copies
 * of a workspace's open files.
 */
import { createLogger } from "@tedix/worker-kit/logger";
import {
	type CollabClientFrame,
	type CollabLiveClientFrame,
	type CollabServerFrame,
	contentToFiles,
	encodeFrame,
	isOversizedMessage,
	parseClientFrame,
	parseOutputRevisionNotice,
} from "./protocol";
import {
	type CollabVerifiedIdentity,
	parseCollabVerifiedIdentity,
} from "./presence";
import {
	type CollabSocket,
	readAttachment,
	type SocketAttachment,
} from "./collab-access";
import { outputRole } from "./collab-room-auth";
import {
	broadcast,
	type CollabRoomContext,
	send,
} from "./collab-room-presence";
import { LiveDocumentTooLargeError } from "./live-documents";

const logger = createLogger({ component: "os.collab.room-sync" });
const FILE_OPEN_FAILED = "This file could not be opened. Try again.";

/** How long a confirmed edit permission is reused while someone keeps typing. */
export const LIVE_EDIT_ACCESS_REUSE_MS = 5_000;
const MAX_OUTPUT_REVISION_BYTES = 1_024;

type CollabDocumentFrame = Exclude<
	CollabClientFrame,
	CollabLiveClientFrame | { t: "presence" }
>;

/** The API tells a workspace's room that one of its files has a new revision. */
export async function outputRevisionRequest(
	room: CollabRoomContext,
	request: Request,
): Promise<Response> {
	if (request.method !== "POST") return new Response(null, { status: 405 });
	if (Number(request.headers.get("Content-Length")) > MAX_OUTPUT_REVISION_BYTES)
		return new Response(null, { status: 413 });
	const text = await request.text();
	if (text.length > MAX_OUTPUT_REVISION_BYTES)
		return new Response(null, { status: 413 });
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return new Response(null, { status: 400 });
	}
	const notice = parseOutputRevisionNotice(body);
	if (!notice) return new Response(null, { status: 400 });
	broadcast(room, { t: "output", ...notice });
	return new Response(null, { status: 204 });
}

export async function appDraftRequest(
	room: CollabRoomContext,
	request: Request,
): Promise<Response> {
	if (request.method !== "POST") return new Response(null, { status: 405 });
	if (isOversizedMessage(Number(request.headers.get("Content-Length"))))
		return new Response(null, { status: 413 });
	const text = await request.text();
	if (isOversizedMessage(new TextEncoder().encode(text).byteLength))
		return new Response(null, { status: 413 });
	let input: { actor?: unknown; canonical?: unknown; submission?: unknown };
	try {
		input = JSON.parse(text);
	} catch {
		return new Response(null, { status: 400 });
	}
	if (!input || typeof input !== "object")
		return new Response(null, { status: 400 });
	const identity = parseCollabVerifiedIdentity(input.actor);
	const base = parseClientFrame(
		JSON.stringify({ t: "base", id: 0, seed: input.canonical }),
	);
	const submit =
		input.submission === undefined
			? null
			: parseClientFrame(
					JSON.stringify({
						t: "submit",
						id: 0,
						submission: input.submission,
					}),
				);
	if (
		!identity ||
		identity.role !== "build" ||
		base?.t !== "base" ||
		!base.seed ||
		(input.submission !== undefined && submit?.t !== "submit")
	)
		return new Response(null, { status: 400 });
	const canonical = {
		revision: base.seed.revision,
		revisionId: base.seed.revisionId,
	};
	await room.authority.seed(new Map(base.seed.files), canonical);
	const before = await room.authority.snapshot();
	if (
		before.canonical.revisionId !== canonical.revisionId ||
		before.canonical.revision > canonical.revision
	)
		return new Response(null, { status: 409 });
	if (before.canonical.revision < canonical.revision) {
		const adopted = await room.authority.adoptCanonical({
			canonical,
			files: new Map(base.seed.files),
			author: identity,
			force: false,
		});
		if (!adopted.ok) return new Response(null, { status: 409 });
		if (adopted.effect !== "current")
			broadcast(room, { t: "canonical", canonical: adopted.canonical });
	}
	const result =
		submit?.t === "submit"
			? await room.authority.submit(submit.submission, identity)
			: undefined;
	const snapshot = await room.authority.snapshot();
	return Response.json({
		...(result ? { result } : {}),
		snapshot: {
			position: snapshot.position,
			canonical: snapshot.canonical,
			files: Object.fromEntries(snapshot.content),
		},
	});
}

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
	outputId: string,
	message: string,
): void {
	const attachment = readAttachment(ws);
	ws.serializeAttachment({
		...attachment,
		live: (attachment.live ?? []).filter((id) => id !== outputId),
	} satisfies SocketAttachment);
	send(ws, { t: "live.closed", outputId, message });
}

export async function liveFrame(
	room: CollabRoomContext,
	ws: CollabSocket,
	frame: CollabLiveClientFrame,
) {
	const attachment = readAttachment(ws);
	const { access, identity } = attachment;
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
		liveRevoked(
			ws,
			frame.outputId,
			"Live editing needs a signed-in workspace member.",
		);
		return;
	}
	const author = identity.key;
	if (frame.t === "live.join") {
		// Following a file needs the same read access as opening it.
		const role = await outputRole(room, access, frame.outputId);
		if (!role) {
			liveRevoked(ws, frame.outputId, "You cannot open this file.");
			return;
		}
		try {
			const view = await room.live.join(frame.outputId, frame.offer);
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
				view,
			});
		} catch (error) {
			if (error instanceof LiveDocumentTooLargeError) {
				send(ws, {
					t: "error",
					id: frame.id,
					message: LiveDocumentTooLargeError.publicMessage,
				});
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
		liveRevoked(ws, frame.outputId, "Open the file again to edit it.");
		return;
	}
	// Every change needs edit access. A permission confirmed moments ago is
	// reused while someone types; a revoked one ends the subscription.
	const key = `${access.userId}\n${frame.outputId}`;
	const confirmed = room.liveEditors.get(key) ?? 0;
	if (Date.now() - confirmed > LIVE_EDIT_ACCESS_REUSE_MS) {
		const role = await outputRole(room, access, frame.outputId);
		if (role !== "build") {
			room.liveEditors.delete(key);
			// Someone who may still read the file keeps following it.
			if (!role) liveRevoked(ws, frame.outputId, "You cannot open this file.");
			if (frame.t === "live.ops")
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
		const doc = await room.live.stamp(frame.outputId, frame);
		if (doc)
			broadcastLive(room, frame.outputId, {
				t: "live.stamp",
				outputId: frame.outputId,
				revision: doc.revision,
				revisionId: doc.revisionId,
				savedSeq: doc.savedSeq,
			});
		return;
	}
	const applied = await room.live.apply(
		frame.outputId,
		frame.ops,
		author,
		Date.now(),
	);
	if (!applied) {
		liveRevoked(ws, frame.outputId, "Open the file again to edit it.");
		return;
	}
	send(ws, {
		t: "live.result",
		id: frame.id,
		outputId: frame.outputId,
		seq: applied.seq,
		results: applied.results,
	});
	if (applied.changes.length > 0 || applied.recoveries)
		broadcastLive(
			room,
			frame.outputId,
			{
				t: "live.changes",
				outputId: frame.outputId,
				seq: applied.seq,
				changes: applied.changes,
				...(applied.recoveries ? { recoveries: applied.recoveries } : {}),
			},
			applied.recoveries ? undefined : ws,
		);
}

/** Only sockets following the file hear about it. */
function broadcastLive(
	room: CollabRoomContext,
	outputId: string,
	frame: CollabServerFrame,
	exclude?: CollabSocket,
): void {
	const payload = encodeFrame(frame);
	for (const ws of room.state.getWebSockets()) {
		if (ws === exclude) continue;
		const attachment = readAttachment(ws);
		if (!attachment.identity || !attachment.live?.includes(outputId)) continue;
		try {
			ws.send(payload);
		} catch {
			// A dying socket; its close handler cleans up.
		}
	}
}
