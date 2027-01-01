/**
 * Collaborative-editing room Durable Object: the OT authority for one document,
 * plus its live presence roster.
 *
 * The room holds live session state only: it is never canonical truth and it never
 * writes D1. Canonical commits flow through the `apps/api` revision contracts.
 * What the DO owns is the ordering of uncommitted edits — `./ot/authority` is
 * the single point at which one submission is transformed onto the head and
 * appended to the revision stream, and a Durable Object is what makes that
 * single-writer, run-to-completion span exist at all.
 *
 * The worker (`src/worker.ts`) authorizes the caller
 * against `apps/api` before routing the upgrade to this DO; by the time `fetch`
 * runs, the request is already authorized for this room. The DO never sees a
 * credential, only the Worker's verified identity and document or Work scope.
 * Access alarms recheck permissions; Work candidates also recheck every operation.
 *
 * The room holds no second copy of D1 truth, but it does know which revision it
 * is grounded on. The server-agreed revision is the base: the stream starts
 * from one seed and every later state is that seed plus an ordered list of
 * changes, so there is no separate draft to reconcile against canonical. What
 * the room records is the answer to "WHICH ONE" — the canonical revision the
 * seed came from (`OtAuthority.seed`) and the offers that carry it forward
 * (`adoptCanonical`) — because a commit's compare-and-swap must be pinned to
 * the revision the user is actually editing, not to whatever D1 reports at the
 * instant they press Commit. Pinning to the latter overwrites a revision
 * committed out of band with text that never saw it.
 *
 * For workspace documents, grounding handshakes come from the client and are safe
 * for the same reason: the authority is a single writer and decides. `seed` is
 * idempotent — two clients racing produce one base, not two — `canonical`
 * adopts only an unedited or byte-identical room unless the user explicitly
 * forces a replacement, and expresses the adoption as one server-authored row
 * rather than a base swap, so every replica converges through the ordinary
 * path; and `ground` is a claim the authority checks against its own stream
 * before it moves anything, so a client can state which position its commit
 * came from without being able to state anything false about it.
 *
 * Hibernation. Uses the WebSocket hibernation API (`state.acceptWebSocket` plus
 * the `webSocketMessage`/`webSocketClose`/`webSocketError` handlers) so rooms
 * can hibernate between access checks. Everything a wake needs is durable: the authority
 * rehydrates the stream from DO storage on first use, and each socket's peer id
 * and verified identity ride in its serialized attachment. Access checks run
 * on a durable alarm while human workspace sessions are connected.
 *   - No snapshot timer. There is nothing to debounce: the
 *     authority enqueues each accepted row inside its synchronous span, and the
 *     DO's output gate holds the broadcast until that write commits, so
 *     durability is per-row and immediate.
 *   - The roster is memory-only and self-healing. Presence is rebuilt from the
 *     clients' periodic re-broadcasts after a wake.
 *
 * Typed structurally against the Durable Object surface it uses (the app's
 * tsconfig ships DOM+ESNext libs, not workers-types), mirroring how
 * `worker.ts` stays testable without Workers-only globals.
 */
import { asRecord, isRecord } from "@tedix/api-contract/utils/is-record";
import type { FetcherLike } from "@tedix/api-client/internal";
import {
	type BillingReadPosition,
	countBillingReads,
} from "@tedix/api-contract/utils/billing-read-counts";
import {
	ROOM_BILLING_READ_COUNTS_PATH,
	ROOM_OLD_LIVE_RECORDS_PATH,
	type RoomOldLiveRecordsRequest,
	WORKSPACE_ROOM_APP_STATE_PATH,
	WORKSPACE_ROOM_OUTPUT_COMMENTS_PATH,
	WORKSPACE_ROOM_OUTPUT_REVISION_PATH,
} from "@tedix/api-contract/utils/workspace-room";
import { RepositoryCandidateRoom } from "./repository-candidate-room";
import { OtAuthority } from "./ot/authority";
import { ChunkedRoomStorage } from "./chunked-storage";
import { LiveDocuments } from "./live-documents";
import { type OldRecordStorage, oldLiveRecords } from "./old-live-records";
import {
	isOversizedMessage,
	MAX_MESSAGE_BYTES,
	parseClientFrame,
} from "./protocol";
import {
	type CollabRoomState,
	type CollabSocket,
	readAttachment,
} from "./collab-access";
import {
	checkAccess,
	revalidateRepositorySockets,
	upgrade,
} from "./collab-room-auth";
import {
	appDraftRequest,
	appStateRequest,
	documentFrame,
	liveFrame,
	outputRevisionRequest,
} from "./collab-room-sync";
import { outputCommentsRequest } from "./collab-room-requests";
import {
	broadcastRow,
	type CollabRoomContext,
	forget,
	noteHeard,
	presenceFrame,
	send,
} from "./collab-room-presence";

/** Counts one slice; a malformed starting point is refused, not restarted. */
function billingReadCounts(
	{ sql, kv }: CollabRoomState["storage"],
	request: unknown,
): Response {
	const from = asRecord(request)?.from;
	if (!sql || !kv || (from !== undefined && !isBillingReadPosition(from)))
		return new Response(null, { status: 400 });
	return Response.json(countBillingReads({ sql, kv }, from));
}

function isBillingReadPosition(value: unknown): value is BillingReadPosition {
	return (
		isRecord(value) &&
		typeof value.table === "string" &&
		typeof value.after === "string" &&
		(value.part === undefined || typeof value.part === "string")
	);
}

export class CollabRoom {
	readonly #room: CollabRoomContext;

	constructor(state: CollabRoomState, env: { API_SERVICE?: FetcherLike } = {}) {
		const authority: OtAuthority = new OtAuthority({
			storage: new ChunkedRoomStorage(state.storage),
			broadcast: (row) => broadcastRow(this.#room, row),
			now: () => Date.now(),
			validateContent: (content) =>
				this.#room.repositoryCandidate.validateContent(content),
		});
		this.#room = {
			state,
			env,
			authority,
			repositoryCandidate: new RepositoryCandidateRoom(
				state.storage,
				authority,
				env.API_SERVICE,
			),
			presence: new Map(),
			live: new LiveDocuments(state.storage),
			liveEditors: new Map(),
		};
	}

	async fetch(request: Request): Promise<Response> {
		const room = this.#room;
		await room.repositoryCandidate.load();
		if (new URL(request.url).pathname === "/__internal/repository-candidate") {
			await revalidateRepositorySockets(room);
			const response = await room.repositoryCandidate.handle(request);
			if (room.repositoryCandidate.sealed)
				await revalidateRepositorySockets(room);
			return response;
		}
		if (
			room.repositoryCandidate.descriptor &&
			new URL(request.url).pathname === "/__internal/app-draft"
		)
			return new Response(null, { status: 409 });
		// Only namespace bindings can address this route; public OS ingress only
		// forwards /collab/... upgrades after its own authorization probe.
		if (new URL(request.url).pathname === "/__internal/app-draft")
			return appDraftRequest(room, request);
		// The API tells a workspace's room that one of its files has a new
		// revision. Like the route above, only a namespace binding reaches it.
		if (new URL(request.url).pathname === WORKSPACE_ROOM_OUTPUT_REVISION_PATH)
			return outputRevisionRequest(room, request);
		if (new URL(request.url).pathname === WORKSPACE_ROOM_APP_STATE_PATH)
			return appStateRequest(room, request);
		if (new URL(request.url).pathname === WORKSPACE_ROOM_OUTPUT_COMMENTS_PATH)
			return outputCommentsRequest(room, request);
		// Operator count over every room, from the API's namespace binding.
		if (new URL(request.url).pathname === ROOM_BILLING_READ_COUNTS_PATH)
			return billingReadCounts(room.state.storage, await request.json());
		// One-time clean-up, from the API's namespace binding.
		if (new URL(request.url).pathname === ROOM_OLD_LIVE_RECORDS_PATH)
			return Response.json(
				await oldLiveRecords(
					room.state.storage as unknown as OldRecordStorage,
					(await request.json()) as RoomOldLiveRecordsRequest,
				),
			);
		return upgrade(room, request);
	}

	/** Alarms and attachments survive hibernation; no credential is retained. */
	async alarm(): Promise<void> {
		await checkAccess(this.#room);
	}

	async webSocketMessage(
		ws: CollabSocket,
		message: ArrayBuffer | string,
	): Promise<void> {
		const room = this.#room;
		// Reject before parsing; an uncorrelated error is followed by a 1009 close.
		if (typeof message !== "string") return;
		if (isOversizedMessage(new TextEncoder().encode(message).byteLength)) {
			send(ws, {
				t: "error",
				id: null,
				message: `Collaboration message exceeds the ${MAX_MESSAGE_BYTES}-byte limit. Reduce the document size and reconnect.`,
			});
			ws.close(1009, "Collaboration message too large.");
			return;
		}
		const frame = parseClientFrame(message);
		if (!frame) return;
		await room.repositoryCandidate.load();
		if (
			room.repositoryCandidate.descriptor ||
			readAttachment(ws).repositoryAccess
		)
			await revalidateRepositorySockets(room);
		const { peerId, identity, repositoryAccess, access } = readAttachment(ws);
		if (!identity) return;
		if (access?.task) {
			if (frame.t === "presence") {
				noteHeard(ws);
				presenceFrame(room, ws, peerId, {}, identity);
			}
			return;
		}
		noteHeard(ws);
		if (room.repositoryCandidate.descriptor && !repositoryAccess) {
			ws.serializeAttachment({ peerId, identity: null });
			room.presence.delete(peerId);
			ws.close(4003, "Repository scope required");
			return;
		}
		if (repositoryAccess && (frame.t === "canonical" || frame.t === "ground")) {
			send(ws, {
				t: "error",
				id: frame.id,
				message: "Repository candidates retain their immutable base",
			});
			return;
		}

		if (
			frame.t === "live.join" ||
			frame.t === "live.steps" ||
			frame.t === "live.saved" ||
			frame.t === "live.stamp" ||
			frame.t === "live.leave"
		) {
			await liveFrame(room, ws, frame);
			return;
		}
		if (frame.t === "presence") {
			presenceFrame(room, ws, peerId, frame.state, identity);
			return;
		}
		if (access?.document) {
			send(ws, {
				t: "error",
				id: frame.id,
				message: "Only this document can be opened.",
			});
			return;
		}
		await documentFrame(room, ws, frame, identity, repositoryAccess);
	}

	async webSocketClose(ws: CollabSocket): Promise<void> {
		forget(this.#room, ws);
	}

	async webSocketError(ws: CollabSocket): Promise<void> {
		forget(this.#room, ws);
	}
}
