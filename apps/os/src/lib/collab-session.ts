/**
 * The browser end of a collaboration room: one `OtClient` over one WebSocket,
 * presented to the editor as an `OtEditSession`. This module is the only place
 * that knows the session is backed by a socket.
 *
 * - No offline log: OT cannot merge a stale local edit, so the client discards
 *   local edits when its base ages out and the surface says so.
 * - Reconnect is a rebuild: a fresh client refetches the base. The session
 *   outlives the swap (the editor keeps its buffer and gets the difference as
 *   one remote change), stays non-null while disconnected, and reports any
 *   unacknowledged edits lost in the swap through `onDiscarded`.
 * - Commits pin their compare-and-swap to the canonical revision the room says
 *   it holds (`CollabCanonicalStamp`), never to what the store reports at commit
 *   time, which would overwrite an out-of-band revision. A newer loaded
 *   revision is offered with a `canonical` frame; the server decides.
 * - A room's own commit is grounded, not offered: the surface takes a
 *   `CollabCommitBasis` before committing and returns it through
 *   `groundCommit`, which the server validates against its stream.
 * - `commitBasis()` is null while edits are unacknowledged, and the surface
 *   disables Commit until they are; submissions compose, so this clears one
 *   round trip after the last keystroke.
 */

import type { WorkspaceOutputRevisionNotice } from "@tedix/api-contract/utils/workspace-room";
import type { CodeChangeSubmitResult } from "@/collab/ot/authority";
import { OtClient, type OtBlockedState } from "@/collab/ot/client";
import {
	type CodeChange,
	type CodeContent,
	diffFiles,
} from "@/collab/ot/code-change";
import type { OtEditSession } from "@/collab/ot/edit-session";
import type { CodeChangeSubmission, CodeChangeRow } from "@/collab/ot/wire";
import {
	type CollabLocation,
	type CollabParticipant,
	type CollabSelection,
	collabParticipantsFromStates,
	mapSelectionThroughChange,
} from "@/collab/presence";
import {
	type CollabCanonicalStamp,
	type CollabClientFrame,
	type CollabServerFrame,
	encodeFrame,
	parseServerFrame,
} from "@/collab/protocol";
import { reportOsIssue } from "@/lib/error-reporting/install";
import type {
	OutputLiveChannel,
	OutputLiveNotice,
	OutputLiveReply,
	OutputLiveRequest,
} from "@/lib/output-live-channel";
import { canonicalFiles, selectionOf } from "./collab-doc-helpers";
import type {
	CollabCommitBasis,
	CollabDocCanonical,
	CollabDocStatus,
	CollabRecoveryResult,
} from "./collab-doc-types";

/** Transport-level failure. `OtClient` retries these; everything else is hard. */
class CollabTransportError extends Error {}

const READINESS_TIMEOUT_MS = 10_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 15_000;
/**
 * How often a client re-publishes its presence. The room's roster is
 * memory-only, so a hibernation wake starts it empty; this is what refills it.
 */
const PRESENCE_REBROADCAST_MS = 15_000;

type SessionHandlers = {
	onStatus(status: CollabDocStatus): void;
	onParticipants(participants: CollabParticipant[]): void;
	/** A file of this workspace has a new saved revision (workspace room only). */
	onOutputRevision?(notice: WorkspaceOutputRevisionNotice): void;
	/** A live document frame that is not a reply (workspace room only). */
	onLive?(notice: OutputLiveNotice): void;
	onBlocked(blocked: OtBlockedState | null): void;
	onDirty(unsynced: boolean): void;
	onUnacknowledged(unacknowledged: boolean): void;
	onDiscarded(): void;
	onCanonical(canonical: CollabCanonicalStamp): void;
	onRecoveryRequired(required: boolean): void;
	onRecoverableFiles(files: Record<string, string> | null): void;
};

/**
 * One live room connection. Implements `OtEditSession` for the editor and
 * `OtClientDelegate` for the OT client; both halves share the socket.
 */
export class CollabSession implements OtEditSession {
	#socket: WebSocket | null = null;
	#client: OtClient | null = null;
	#nextRequestId = 1;
	#requests = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (error: unknown) => void }
	>();
	#deliverRows: ((rows: readonly CodeChangeRow[]) => void) | null = null;
	#listeners = new Set<(change: CodeChange) => void>();
	/** What the editor is displaying; the base every emitted change is relative to. */
	#content: CodeContent = new Map();
	#peerId = 0;
	#peers = new Map<number, unknown>();
	#location: CollabLocation | null = null;
	#selection: CollabSelection | null = null;
	#blocked: OtBlockedState | null = null;
	#ready = false;
	#disposed = false;
	/** The room's own grounding stamp, from the handshake and later broadcasts. */
	#roomCanonical: CollabCanonicalStamp | null = null;
	/** The (target, room) pair already offered, so a refusal is not retried forever. */
	#offered: string | null = null;
	/**
	 * The most recent commit this client made and the basis it was written from, until the room is
	 * grounded on it. What makes a `ground` frame possible at all — see the module header.
	 */
	#committed: {
		basis: CollabCommitBasis;
		revision: number;
		revisionId: string | null;
	} | null = null;
	/**
	 * The socket died while the OT client still held edits the server had not agreed to.
	 *
	 * Those edits die with the client — `#teardownSocket` disposes it and the replacement rebuilds
	 * from a fresh base fetch, so the replacement has no buffers to notice the loss in. The client's
	 * own discard signal therefore cannot fire for this path, and without this latch the reconnect
	 * was silent: the typed character vanished, `discarded` stayed 0, and the surface went on
	 * promising Commit "as soon as the room has them" about edits the room would never see.
	 *
	 * Reported once the replacement client has published the room's content, not at teardown, so the
	 * warning's claim that the document below is what everyone sees is true when it is rendered.
	 *
	 * And the latch is a suspicion, not a verdict. `hasLocalEdits()` is also true for a submission
	 * the server already accepted whose response died with the socket: the replacement's base
	 * already contains that character, its republish is byte-identical to what this session last
	 * showed, and nothing was lost at all. Warning there is exactly the spurious alert
	 * `@/collab/ot/client` refuses to raise on its own path -- it teaches the user to ignore the
	 * true one. So the republish decides: no delta, no discard. The latch is still cleared either
	 * way, because a suspicion that survives its own resolution re-fires on every later row.
	 */
	#lostLocalEdits = false;
	#recoverableFiles: Record<string, string> | null = null;
	#lastLocalFiles: Record<string, string> | null = null;
	#reconnectMs = RECONNECT_BASE_MS;
	#reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	#presenceTimer: ReturnType<typeof setInterval> | null = null;
	#readinessTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private readonly url: string,
		private readonly canonical: () => CollabDocCanonical | null,
		private readonly path: string,
		private readonly handlers: SessionHandlers,
		private paused = false,
	) {
		const initial = canonical();
		if (paused && initial)
			this.#content = new Map(canonicalFiles(initial, path));
		this.#connect();
		if (!this.paused)
			this.#presenceTimer = setInterval(
				() => this.#sendPresence(),
				PRESENCE_REBROADCAST_MS,
			);
	}

	// =====================================================================
	// OtEditSession

	text(path: string): string {
		return this.#content.get(path) ?? "";
	}

	applyLocal(change: CodeChange, path: string, newText: string): void {
		const client = this.#client;
		if (!client || !this.#ready) return;
		client.applyLocalChange(change);
		const next = client.getContent();
		this.#content = next;
		if (this.canonical()?.files)
			this.#lastLocalFiles = Object.fromEntries(next);
		this.#mapPeerSelections(change);
		// The editor already applied `change` to its own buffer. If the client's
		// content disagrees, the two replicas have diverged and the quiet failure
		// is the dangerous one — hand the editor the correcting delta instead.
		const applied = next.get(path) ?? "";
		if (applied !== newText) {
			const corrective = diffFiles(
				new Map([[path, newText]]),
				new Map([[path, applied]]),
			);
			if (corrective.length > 0) this.#emit(corrective);
		}
	}

	onRemote(listener: (change: CodeChange) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	blocked(): OtBlockedState | null {
		return this.#blocked;
	}

	// =====================================================================
	// Canonical grounding

	/**
	 * The room said which canonical revision its content represents — on the
	 * handshake, in an offer's answer, or in the broadcast that follows a peer's
	 * adoption. Record it, publish it, and then decide whether the revision this
	 * surface has loaded is newer.
	 */
	#observeCanonical(canonical: CollabCanonicalStamp): void {
		this.#roomCanonical = canonical;
		this.handlers.onCanonical(canonical);
		this.#maybeOfferCanonical();
	}

	/**
	 * Offer the room the canonical revision this surface loaded, when it is newer
	 * than the room's own grounding.
	 *
	 * One offer per (target, room) pair. The server decides, and its refusal of an
	 * edited room is a state only the user can resolve — re-offering it on every
	 * broadcast would be a retry loop against a decision that will not change.
	 * A newer target, or a room that has since moved, is a different pair and is
	 * offered again.
	 */
	#maybeOfferCanonical(): void {
		const target = this.canonical();
		const room = this.#roomCanonical;
		if (target === null || room === null) return;
		if (target.revision <= room.revision) {
			// The room is at or ahead of what this surface loaded, so there is
			// nothing to adopt and nothing for the user to resolve.
			this.#offered = null;
			this.handlers.onRecoveryRequired(false);
			return;
		}
		const pair = `${target.revision}:${room.revision}`;
		if (this.#offered === pair) return;
		this.#offered = pair;
		// A revision this client committed is not an offer to adopt: the room is
		// already ahead of it and would be refused. Prove where it came from
		// instead. See the module header.
		const committed = this.#committed;
		if (committed !== null && committed.revision === target.revision) {
			void this.#groundOn(committed);
			return;
		}
		void this.#offerCanonical(target, false);
	}

	/**
	 * The text and stream position a commit would be written from, taken in one synchronous read.
	 *
	 * `null` while this client holds unacknowledged edits: the displayed text is then `#applied`
	 * plus buffers the server has not agreed to, so no stream position describes it and there is
	 * nothing the room could later be grounded on. A commit must not proceed on a `null` basis —
	 * see the module header. The surface learns the same fact reactively through
	 * `onUnacknowledged`, and this read is the guard in the span that starts the commit.
	 */
	commitBasis(): CollabCommitBasis | null {
		const client = this.#client;
		if (
			!client ||
			!this.#ready ||
			client.hasLocalEdits() ||
			this.#recoverableFiles
		)
			return null;
		return {
			text: client.getContent().get(this.path) ?? "",
			...(this.canonical()?.files ? { files: [...client.getContent()] } : {}),
			position: client.getPosition(),
		};
	}

	clearRecoverableFiles(): void {
		this.#recoverableFiles = null;
		this.handlers.onRecoverableFiles(null);
	}

	/**
	 * A commit landed: re-ground the room on the revision it produced.
	 *
	 * Sent immediately rather than waiting for the surface's query to refetch, because until the
	 * room's stamp moves every peer's commit is still pinned to the revision this one superseded.
	 * The record is kept so a later refetch of the same revision grounds instead of offering.
	 */
	groundCommit(
		basis: CollabCommitBasis,
		revision: number,
		revisionId: string | null,
	): void {
		const committed = { basis, revision, revisionId };
		this.#committed = committed;
		void this.#groundOn(committed);
	}

	/**
	 * Send one `ground` frame and take the room's answer.
	 *
	 * A refusal means the position this commit named no longer describes the room — a peer's row
	 * landed on top of it, or the window aged out. Drop the record and reconsider: the ordinary
	 * offer can still succeed if the room has since converged on the committed text byte for byte,
	 * and if it has not, the user gets the explicit recovery they would have got anyway.
	 */
	async #groundOn(committed: {
		basis: CollabCommitBasis;
		revision: number;
		revisionId: string | null;
	}): Promise<void> {
		let frame: Extract<CollabServerFrame, { t: "canonicalResult" }>;
		try {
			const answer = await this.#request({
				t: "ground",
				id: 0,
				offer: {
					revision: committed.revision,
					revisionId: committed.revisionId,
					files: committed.basis.files ?? [[this.path, committed.basis.text]],
				},
				at: committed.basis.position,
			});
			if (answer.t !== "canonicalResult") return;
			frame = answer;
		} catch {
			// The socket died under the claim. Nothing was written; the next
			// handshake re-observes the room's grounding and this record is retried.
			return;
		}
		const refused = frame.outcome === "edited";
		if (refused && this.#committed === committed) {
			this.#committed = null;
			this.#offered = null;
		}
		this.handlers.onRecoveryRequired(refused);
		this.#roomCanonical = frame.canonical;
		this.handlers.onCanonical(frame.canonical);
		if (refused) this.#maybeOfferCanonical();
	}

	/**
	 * Send one offer. `force` is the user's explicit, warned choice to replace an
	 * edited room's content and is never set by this module's own initiative.
	 */
	async #offerCanonical(
		target: CollabDocCanonical,
		force: boolean,
	): Promise<CollabRecoveryResult> {
		let frame: Extract<CollabServerFrame, { t: "canonicalResult" }>;
		try {
			const answer = await this.#request({
				t: "canonical",
				id: 0,
				offer: {
					revision: target.revision,
					revisionId: target.revisionId,
					files: canonicalFiles(target, this.path),
				},
				...(force ? { force: true } : {}),
			});
			if (answer.t !== "canonicalResult")
				return {
					ok: false,
					message: "The shared draft did not confirm recovery. Try again.",
				};
			frame = answer;
		} catch {
			return {
				ok: false,
				message:
					"Recovery was not confirmed. Reconnect and check the draft before trying again.",
			};
		}
		// The room holds edits this revision would replace. Only the user can
		// resolve that, through `replaceWithCanonical`.
		this.handlers.onRecoveryRequired(frame.outcome === "edited");
		this.#roomCanonical = frame.canonical;
		this.handlers.onCanonical(frame.canonical);
		if (
			frame.outcome === "adopted" ||
			frame.outcome === "repaired" ||
			(frame.outcome === "current" &&
				(!force ||
					diffFiles(this.#content, new Map(canonicalFiles(target, this.path)))
						.length === 0))
		)
			return { ok: true };
		return {
			ok: false,
			message:
				frame.outcome === "current"
					? "The shared draft was not replaced. Reload the document and compare again."
					: `The shared draft could not be restored (${frame.outcome}). Your draft remains available to download. Try again after reconnecting.`,
		};
	}

	/**
	 * The user's explicit choice to replace the shared draft. It lands as one
	 * ordinary server-authored change, so peers see the document converge rather
	 * than being reset underneath them.
	 */
	replaceWithCanonical(): Promise<CollabRecoveryResult> {
		const target = this.canonical();
		if (target === null)
			return Promise.resolve({
				ok: false,
				message: "The saved version has not loaded yet.",
			});
		return this.#offerCanonical(target, true);
	}

	/** The surface loaded a different canonical revision; reconsider the offer. */
	canonicalChanged(): void {
		this.#maybeOfferCanonical();
	}

	// =====================================================================
	// Surface-driven presence

	setLocation(location: CollabLocation | null): void {
		this.#location = location;
		this.#sendPresence();
	}

	setSelection(selection: CollabSelection | null): void {
		this.#selection = selection;
		this.#sendPresence();
	}

	// =====================================================================
	// Lifecycle

	setPaused(paused: boolean): void {
		if (this.#disposed || this.paused === paused) return;
		this.paused = paused;
		if (paused) {
			if (this.#reconnectTimer !== null) clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = null;
			if (this.#presenceTimer !== null) clearInterval(this.#presenceTimer);
			this.#presenceTimer = null;
			this.#teardownSocket();
		} else {
			this.#connect();
			this.#presenceTimer = setInterval(
				() => this.#sendPresence(),
				PRESENCE_REBROADCAST_MS,
			);
		}
	}

	retry(): void {
		if (this.#disposed || this.paused || this.#ready) return;
		if (this.#reconnectTimer !== null) clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = null;
		this.#teardownSocket();
		this.#connect();
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#presenceTimer !== null) clearInterval(this.#presenceTimer);
		if (this.#reconnectTimer !== null) clearTimeout(this.#reconnectTimer);
		this.#teardownSocket();
	}

	#connect(): void {
		if (this.#disposed || this.paused) return;
		this.handlers.onStatus("connecting");
		let socket: WebSocket;
		try {
			socket = new WebSocket(this.url);
		} catch (error) {
			reportOsIssue("collab.socket-open", error, { severity: "warning" });
			this.handlers.onStatus("disconnected");
			this.#scheduleReconnect();
			return;
		}
		this.#socket = socket;
		// Opening a socket is not room readiness: the base reply must arrive too.
		this.#readinessTimer = setTimeout(() => {
			if (this.#socket !== socket || this.#ready) return;
			this.#teardownSocket();
			this.#scheduleReconnect();
		}, READINESS_TIMEOUT_MS);
		socket.addEventListener("open", () => {
			if (this.#socket !== socket) return;
			this.#reconnectMs = RECONNECT_BASE_MS;
			this.#sendPresence();
			// A fresh client per socket: see the module header. The session object
			// the editor holds is unaffected; it receives the difference as one
			// ordinary remote change once the base lands.
			const client = new OtClient({
				fetchBase: async () => {
					const seed = this.canonical();
					const frame = await this.#request({
						t: "base",
						id: 0,
						...(seed === null
							? {}
							: {
									seed: {
										revision: seed.revision,
										revisionId: seed.revisionId,
										files: canonicalFiles(seed, this.path),
									},
								}),
					});
					if (frame.t !== "base") throw new Error("Unexpected base reply.");
					// The handshake is where the room says which canonical revision its content
					// represents. Recording it here is what lets the surface pin a commit to the
					// document the user is actually editing.
					this.#observeCanonical(frame.canonical);
					return {
						position: {
							generation: frame.generation,
							revision: frame.revision,
						},
						content: new Map(frame.files),
					};
				},
				submit: async (submission: CodeChangeSubmission) => {
					const frame = await this.#request({ t: "submit", id: 0, submission });
					if (frame.t !== "result") {
						throw new Error("Unexpected submission reply.");
					}
					return frame.result satisfies CodeChangeSubmitResult;
				},
				isTransientError: (error) => error instanceof CollabTransportError,
				subscribe: (deliver) => {
					this.#deliverRows = deliver;
					return () => {
						if (this.#deliverRows === deliver) this.#deliverRows = null;
					};
				},
				onRemoteChange: (events) => {
					this.#ready = true;
					if (this.#readinessTimer !== null) clearTimeout(this.#readinessTimer);
					this.#readinessTimer = null;
					this.handlers.onStatus("connected");
					const republished = this.#publish(
						events.length > 0
							? events.map(({ path, change }) => [path, change])
							: null,
					);
					// The room's content is now on screen, so the loss the previous socket took
					// with it can be reported truthfully -- and only if there was one. Read and
					// cleared in one await-free span so a second publish cannot double-count the
					// same loss, and reported only when the republish actually moved the document:
					// see `#lostLocalEdits` for the accepted-but-unacknowledged case this filters.
					if (this.#lostLocalEdits) {
						this.#lostLocalEdits = false;
						if (republished) this.handlers.onDiscarded();
						else this.clearRecoverableFiles();
					}
				},
				onLocalEditsDiscarded: () => {
					if (this.#lastLocalFiles && !this.#recoverableFiles) {
						this.#recoverableFiles = this.#lastLocalFiles;
						this.handlers.onRecoverableFiles(this.#recoverableFiles);
					}
					this.handlers.onDiscarded();
				},
				onDirtyState: (dirty) => this.handlers.onDirty(dirty),
				onUnacknowledgedEdits: (unacknowledged) =>
					this.handlers.onUnacknowledged(unacknowledged),
				onBlocked: (blocked) => {
					this.#blocked = blocked;
					this.handlers.onBlocked(blocked);
				},
				onFatalError: (error) => {
					// The client cannot recover; only a new one can. Dropping the socket
					// is what produces one, on the reconnect ladder's own schedule.
					reportOsIssue("collab.session", error);
					this.#teardownSocket();
					this.#scheduleReconnect();
				},
			});
			this.#client = client;
			client.start();
		});
		socket.addEventListener("message", (event) => {
			if (this.#socket !== socket) return;
			if (typeof event.data !== "string") return;
			this.#handleFrame(event.data);
		});
		const drop = () => {
			if (this.#socket !== socket) return;
			this.#teardownSocket();
			this.#scheduleReconnect();
		};
		socket.addEventListener("close", drop);
		socket.addEventListener("error", drop);
	}

	#teardownSocket(): void {
		if (this.#readinessTimer !== null) clearTimeout(this.#readinessTimer);
		this.#readinessTimer = null;
		const socket = this.#socket;
		this.#socket = null;
		this.#ready = false;
		// Read in the same await-free span that destroys the buffers, and latched rather than
		// reported: the replacement client cannot see edits that died with its predecessor, and
		// until it has published the room's content there is nothing truthful to say about them.
		if (this.#client?.hasLocalEdits() === true) {
			this.#lostLocalEdits = true;
			if (this.canonical()?.files && !this.#recoverableFiles) {
				this.#recoverableFiles = Object.fromEntries(this.#client.getContent());
				this.handlers.onRecoverableFiles(this.#recoverableFiles);
			}
		}
		this.#client?.dispose();
		this.#client = null;
		this.#deliverRows = null;
		this.#failPendingRequests();
		this.#peers = new Map();
		this.handlers.onParticipants([]);
		this.handlers.onStatus("disconnected");
		try {
			socket?.close();
		} catch {
			// Already closing; nothing to do.
		}
	}

	#scheduleReconnect(): void {
		if (this.#disposed || this.paused || this.#reconnectTimer !== null) return;
		const delay = this.#reconnectMs;
		this.#reconnectMs = Math.min(delay * 2, RECONNECT_MAX_MS);
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = null;
			this.#connect();
		}, delay);
	}

	// =====================================================================
	// Frames

	#handleFrame(data: string): void {
		const frame = parseServerFrame(data);
		if (!frame) return;
		switch (frame.t) {
			case "hello":
				this.#peerId = frame.peerId;
				this.#sendPresence();
				return;
			case "presence":
				this.#peers = new Map(frame.peers);
				this.handlers.onParticipants(
					collabParticipantsFromStates(this.#peers, this.#peerId),
				);
				return;
			case "row":
				this.#deliverRows?.([frame.row]);
				return;
			case "output":
				this.handlers.onOutputRevision?.(frame);
				return;
			case "live.changes":
			case "live.stamp":
			case "live.closed":
				this.handlers.onLive?.(frame);
				return;
			case "canonical":
				// A peer moved the room's grounding. Every socket is told, so no peer
				// keeps pinning its commits to a revision the room has left behind.
				this.#observeCanonical(frame.canonical);
				return;
			case "base":
			case "canonicalResult":
			case "result":
			case "live.state":
			case "live.result": {
				this.#requests.get(frame.id)?.resolve(frame);
				this.#requests.delete(frame.id);
				return;
			}
			case "error": {
				if (frame.id === null) return;
				this.#requests.get(frame.id)?.reject(new Error(frame.message));
				this.#requests.delete(frame.id);
				return;
			}
		}
	}

	/** Whether frames can be sent and the room has answered this socket. */
	get connected(): boolean {
		return this.#ready && this.#socket?.readyState === WebSocket.OPEN;
	}

	/** A live document request over this socket; see `@/lib/output-live-channel`. */
	requestLive(frame: OutputLiveRequest): Promise<OutputLiveReply> {
		return this.#request({ ...frame, id: 0 } as Extract<
			CollabClientFrame,
			{ id: number }
		>) as Promise<OutputLiveReply>;
	}

	/** A live document frame that needs no reply. */
	sendLive(frame: Parameters<OutputLiveChannel["send"]>[0]): boolean {
		const socket = this.#socket;
		if (!socket || socket.readyState !== WebSocket.OPEN) return false;
		try {
			socket.send(encodeFrame(frame));
			return true;
		} catch {
			return false;
		}
	}

	#request(
		frame: Extract<CollabClientFrame, { id: number }>,
	): Promise<
		Extract<
			CollabServerFrame,
			| { t: "base" }
			| { t: "canonicalResult" }
			| { t: "result" }
			| { t: "live.state" }
			| { t: "live.result" }
		>
	> {
		return new Promise((resolve, reject) => {
			const socket = this.#socket;
			if (!socket || socket.readyState !== WebSocket.OPEN) {
				reject(new CollabTransportError("The collaboration socket is closed."));
				return;
			}
			const id = this.#nextRequestId++;
			this.#requests.set(id, {
				resolve: resolve as (value: unknown) => void,
				reject,
			});
			try {
				socket.send(encodeFrame({ ...frame, id }));
			} catch (error) {
				this.#requests.delete(id);
				reject(new CollabTransportError((error as Error).message));
			}
		});
	}

	/**
	 * Every outstanding request dies with the socket, as a transient failure:
	 * the OT client must resend its in-flight submission byte-identically rather
	 * than discard the user's work over a dropped connection.
	 */
	#failPendingRequests(): void {
		const pending = [...this.#requests.values()];
		this.#requests.clear();
		for (const request of pending) {
			request.reject(
				new CollabTransportError("The collaboration socket closed."),
			);
		}
	}

	#sendPresence(): void {
		const socket = this.#socket;
		if (!socket || socket.readyState !== WebSocket.OPEN) return;
		try {
			socket.send(
				encodeFrame({
					t: "presence",
					state: {
						...(this.#location ? { location: this.#location } : {}),
						...(this.#selection ? { selection: this.#selection } : {}),
					},
				}),
			);
		} catch {
			// The close handler owns the failure.
		}
	}

	// =====================================================================
	// Content

	/**
	 * Publish the client's content to the editor.
	 *
	 * `change` is the precise per-file delta when the client had one. `null`
	 * means coarse — a rebuild — and the delta is derived by diffing the content
	 * we last published against the new one, so the editor still receives an
	 * ordinary change it can apply in place instead of losing its cursor to a
	 * wholesale reload.
	 *
	 * Returns whether the document actually moved. An empty delta means this session is already
	 * displaying the content the client now holds, which is what tells a rebuild apart from a
	 * data loss -- see `#lostLocalEdits`.
	 */
	#publish(change: CodeChange | null): boolean {
		const client = this.#client;
		if (!client) return false;
		const next = client.getContent();
		const delta = change ?? diffFiles(this.#content, next);
		if (client.hasLocalEdits() && this.canonical()?.files)
			this.#lastLocalFiles = Object.fromEntries(next);
		this.#content = next;
		if (delta.length === 0) return false;
		this.#mapPeerSelections(delta);
		this.#emit(delta);
		return true;
	}

	#emit(change: CodeChange): void {
		for (const listener of this.#listeners) listener(change);
	}

	/**
	 * Carry every peer caret across a change that has just been applied. A peer
	 * publishes offsets against the text it saw; each replica keeps them true by
	 * mapping across the changes it applies afterwards (see `@/collab/presence`).
	 */
	#mapPeerSelections(change: CodeChange): void {
		let moved = false;
		for (const [peerId, state] of this.#peers) {
			const selection = selectionOf(state);
			if (!selection) continue;
			const mapped = mapSelectionThroughChange(selection, change);
			if (mapped === selection) continue;
			moved = true;
			const next = { ...(state as Record<string, unknown>) };
			if (mapped) next.selection = mapped;
			else delete next.selection;
			this.#peers.set(peerId, next);
		}
		if (moved) {
			this.handlers.onParticipants(
				collabParticipantsFromStates(this.#peers, this.#peerId),
			);
		}
	}
}
