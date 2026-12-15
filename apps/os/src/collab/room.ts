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
import {
	serviceBindingFetch,
	type FetcherLike,
} from "@tedix/api-client/internal";
import {
	RepositoryCandidateDescriptorSchema,
	type RepositoryCandidateDescriptor,
} from "@tedix/api-contract/schemas/repository-candidate";
import { RepositoryCandidateRoom } from "./repository-candidate-room";
import { OtAuthority, type OtAuthorityStorage } from "./ot/authority";
import type { CodeChangeRow } from "./ot/wire";
import { ChunkedRoomStorage } from "./chunked-storage";
import { LiveDocuments } from "./live-documents";
import {
	type CollabLiveClientFrame,
	type CollabServerFrame,
	contentToFiles,
	encodeFrame,
	isOversizedMessage,
	MAX_MESSAGE_BYTES,
	parseClientFrame,
	parseOutputRevisionNotice,
} from "./protocol";
import { WORKSPACE_ROOM_OUTPUT_REVISION_PATH } from "@tedix/api-contract/utils/workspace-room";
import {
	COLLAB_PRESENCE_HEADER,
	type CollabVerifiedIdentity,
	parseCollabPresenceHeader,
	parseCollabVerifiedIdentity,
	sanitizeCollabPresenceState,
} from "./presence";

export interface CollabSocket {
	send(data: ArrayBuffer | Uint8Array | string): void;
	close(code?: number, reason?: string): void;
	serializeAttachment(value: unknown): void;
	deserializeAttachment(): unknown;
}

/** OT storage plus durable access-check alarms. */
export type CollabStorage = OtAuthorityStorage & {
	getAlarm?(): Promise<number | null>;
	setAlarm?(at: number): Promise<void>;
};

export interface CollabRoomState {
	readonly storage: CollabStorage;
	acceptWebSocket(ws: CollabSocket): void;
	getWebSockets(): CollabSocket[];
}

interface AcceptableSocket extends CollabSocket {
	accept(): void;
}

type WebSocketPairCtor = new () => { 0: AcceptableSocket; 1: AcceptableSocket };

/**
 * What survives hibernation per socket: the peer id its presence is filed
 * under, and the Worker-verified identity every frame from it is attributed to.
 * The identity must be durable — a wake must not have to re-derive a principal
 * it can no longer authenticate, and it is what `sanitizeCollabPresenceState`
 * overwrites `user` with on every presence frame.
 */
interface SocketAttachment {
	peerId: number;
	identity: CollabVerifiedIdentity | null;
	repositoryAccess?: {
		descriptor: RepositoryCandidateDescriptor;
		userId: string;
	};
	access?: {
		workspaceId: string;
		userId: string;
		role?: "use" | "build";
		appDraft?: { gadgetId: string; proposalId: string; baseRevisionId: string };
	};
	/** Files this socket follows live; see `#live`. */
	live?: string[];
}

/** How long a confirmed edit permission is reused while someone keeps typing. */
export const LIVE_EDIT_ACCESS_REUSE_MS = 5_000;

export const COLLAB_ACCESS_CHECK_MS = 45_000;

function parseAccess(value: unknown): SocketAttachment["access"] {
	if (typeof value !== "object" || value === null) return undefined;
	const scope = value as Record<string, unknown>;
	if (
		scope.appDraft !== undefined &&
		(typeof scope.appDraft !== "object" || scope.appDraft === null)
	)
		return undefined;
	const appDraft = scope.appDraft as Record<string, unknown> | undefined;
	if (
		appDraft &&
		(typeof appDraft.gadgetId !== "string" ||
			typeof appDraft.proposalId !== "string" ||
			typeof appDraft.baseRevisionId !== "string")
	)
		return undefined;
	return typeof scope.workspaceId === "string" &&
		scope.workspaceId.length > 0 &&
		typeof scope.userId === "string" &&
		scope.userId.length > 0
		? {
				workspaceId: scope.workspaceId,
				userId: scope.userId,
				role: scope.role === "use" ? "use" : "build",
				...(appDraft
					? {
							appDraft: {
								gadgetId: appDraft.gadgetId as string,
								proposalId: appDraft.proposalId as string,
								baseRevisionId: appDraft.baseRevisionId as string,
							},
						}
					: {}),
			}
		: undefined;
}

function parseRepositoryAccess(
	value: unknown,
): SocketAttachment["repositoryAccess"] {
	if (!value || typeof value !== "object") return undefined;
	const input = value as Record<string, unknown>;
	const descriptor = RepositoryCandidateDescriptorSchema.safeParse(
		input.descriptor,
	);
	return descriptor.success &&
		typeof input.userId === "string" &&
		input.userId.length > 0
		? { descriptor: descriptor.data, userId: input.userId }
		: undefined;
}

const MAX_SOCKETS = 32;
/** 1013 = "try again later": the room is over its concurrency cap. */
const CLOSE_ROOM_FULL = 1013;

function readAttachment(ws: CollabSocket): SocketAttachment {
	try {
		const value = ws.deserializeAttachment();
		if (typeof value === "object" && value !== null) {
			const attachment = value as Record<string, unknown>;
			return {
				peerId:
					Number.isSafeInteger(attachment.peerId) &&
					(attachment.peerId as number) >= 0
						? (attachment.peerId as number)
						: 0,
				identity: parseCollabVerifiedIdentity(attachment.identity),
				access: parseAccess(attachment.access),
				repositoryAccess: parseRepositoryAccess(attachment.repositoryAccess),
				...(Array.isArray(attachment.live)
					? {
							live: attachment.live.filter(
								(id): id is string => typeof id === "string",
							),
						}
					: {}),
			};
		}
	} catch {
		// A socket without an attachment yet; fall through to the empty shape.
	}
	return { peerId: 0, identity: null };
}

export class CollabRoom {
	readonly #authority: OtAuthority;
	readonly #repositoryCandidate: RepositoryCandidateRoom;

	/**
	 * The live roster: peer id -> sanitized presence state. Memory-only on
	 * purpose. Presence describes who is connected right now, so persisting it
	 * would mean persisting a claim that a wake cannot verify and a crash cannot
	 * retract; clients re-broadcast on an interval, so an emptied roster refills
	 * itself within one period.
	 */
	readonly #presence = new Map<number, Record<string, unknown>>();

	/** Live copies of the workspace's open documents. */
	readonly #live: LiveDocuments;
	/** Recently confirmed edit permissions, keyed by user and file. */
	readonly #liveEditors = new Map<string, number>();

	constructor(
		private readonly state: CollabRoomState,
		private readonly env: { API_SERVICE?: FetcherLike } = {},
	) {
		this.#authority = new OtAuthority({
			storage: new ChunkedRoomStorage(state.storage),
			broadcast: (row) => this.#broadcastRow(row),
			now: () => Date.now(),
			validateContent: (content) =>
				this.#repositoryCandidate.validateContent(content),
		});
		this.#repositoryCandidate = new RepositoryCandidateRoom(
			state.storage,
			this.#authority,
			env.API_SERVICE,
		);
		this.#live = new LiveDocuments(state.storage);
	}

	async fetch(request: Request): Promise<Response> {
		await this.#repositoryCandidate.load();
		if (new URL(request.url).pathname === "/__internal/repository-candidate") {
			await this.#revalidateRepositorySockets();
			const response = await this.#repositoryCandidate.handle(request);
			if (this.#repositoryCandidate.sealed)
				await this.#revalidateRepositorySockets();
			return response;
		}
		if (
			this.#repositoryCandidate.descriptor &&
			new URL(request.url).pathname === "/__internal/app-draft"
		)
			return new Response(null, { status: 409 });
		// Only namespace bindings can address this route; public OS ingress only
		// forwards /collab/... upgrades after its own authorization probe.
		if (new URL(request.url).pathname === "/__internal/app-draft")
			return this.#appDraftRequest(request);
		// The API tells a workspace's room that one of its files has a new
		// revision. Like the route above, only a namespace binding reaches it.
		if (new URL(request.url).pathname === WORKSPACE_ROOM_OUTPUT_REVISION_PATH) {
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const text = await request.text();
			if (text.length > 1_024) return new Response(null, { status: 413 });
			let body: unknown;
			try {
				body = JSON.parse(text);
			} catch {
				return new Response(null, { status: 400 });
			}
			const notice = parseOutputRevisionNotice(body);
			if (!notice) return new Response(null, { status: 400 });
			this.#broadcast({ t: "output", ...notice });
			return new Response(null, { status: 204 });
		}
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

		if (this.state.getWebSockets().length >= MAX_SOCKETS) {
			// Accept outside the hibernation set purely to deliver the close code.
			server.accept();
			server.close(CLOSE_ROOM_FULL, "Room is at capacity; try again later.");
			return new Response(null, {
				status: 101,
				webSocket: client,
			} as ResponseInit);
		}

		const peerId = this.#nextPeerId();
		const access = parseAccess(
			JSON.parse(request.headers.get("X-Tedix-Collab-Access") ?? "null"),
		);
		const repositoryAccess = parseRepositoryAccess(
			JSON.parse(
				request.headers.get("X-Tedix-Repository-Candidate-Access") ?? "null",
			),
		);
		if (this.#repositoryCandidate.descriptor || repositoryAccess) {
			if (
				access ||
				!repositoryAccess ||
				!this.#repositoryCandidate.matches(repositoryAccess.descriptor)
			)
				return new Response(null, { status: 403 });
			const roles = await this.#repositoryCandidate.access([
				repositoryAccess.userId,
			]);
			if (roles[repositoryAccess.userId] !== "build")
				return new Response(null, { status: 403 });
		}
		if (
			(access || repositoryAccess) &&
			(!this.env.API_SERVICE || !this.state.storage.setAlarm)
		) {
			return new Response("Access revalidation unavailable.\n", {
				status: 503,
			});
		}
		this.state.acceptWebSocket(server);
		server.serializeAttachment({
			peerId,
			identity,
			access,
			repositoryAccess,
		} satisfies SocketAttachment);
		if (access || repositoryAccess) await this.#scheduleAccessCheck();
		this.#send(server, { t: "hello", peerId });
		if (this.#presence.size > 0) {
			this.#send(server, { t: "presence", peers: [...this.#presence] });
		}

		return new Response(null, {
			status: 101,
			webSocket: client,
		} as ResponseInit);
	}

	async #scheduleAccessCheck(): Promise<void> {
		if ((await this.state.storage.getAlarm?.()) != null) return;
		await this.state.storage.setAlarm?.(Date.now() + COLLAB_ACCESS_CHECK_MS);
	}

	/** Alarms and attachments survive hibernation; no credential is retained. */
	async alarm(): Promise<void> {
		await this.#repositoryCandidate.load();
		await this.#revalidateRepositorySockets();
		const groups = new Map<string, { ws: CollabSocket; userId: string }[]>();
		for (const ws of this.state.getWebSockets()) {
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
					if (!this.env.API_SERVICE) throw new Error("API_SERVICE unavailable");
					const response = await serviceBindingFetch(this.env.API_SERVICE)(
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
					const body = (await response.json()) as {
						roles?: Record<string, unknown>;
					};
					roles = body.roles ?? {};
				} catch {
					// A room cannot keep its authority when revalidation is unavailable.
				}
				for (const { ws, userId } of peers) {
					if (roles[userId] === (readAttachment(ws).access?.role ?? "build"))
						continue;
					const { peerId } = readAttachment(ws);
					ws.serializeAttachment({ peerId, identity: null });
					this.#presence.delete(peerId);
					ws.close(4003, "Workspace access changed; reconnect.");
				}
			}),
		);
		this.#broadcastPresence();
		if (
			this.state
				.getWebSockets()
				.some(
					(ws) =>
						readAttachment(ws).access || readAttachment(ws).repositoryAccess,
				)
		) {
			await this.#scheduleAccessCheck();
		}
	}

	async #revalidateRepositorySockets(): Promise<void> {
		const peers = this.state
			.getWebSockets()
			.map((ws) => ({ ws, attachment: readAttachment(ws) }))
			.filter(
				({ attachment }) => attachment.identity && attachment.repositoryAccess,
			);
		if (peers.length === 0) return;
		const roles = await this.#repositoryCandidate.access([
			...new Set(
				peers.map(({ attachment }) => attachment.repositoryAccess!.userId),
			),
		]);
		for (const { ws, attachment } of peers) {
			const access = attachment.repositoryAccess!;
			if (
				this.#repositoryCandidate.matches(access.descriptor) &&
				roles[access.userId] === "build"
			)
				continue;
			ws.serializeAttachment({ peerId: attachment.peerId, identity: null });
			this.#presence.delete(attachment.peerId);
			ws.close(
				4003,
				"Repository authority changed; keep a copy of your edits.",
			);
		}
		this.#broadcastPresence();
	}

	/**
	 * A peer id names one socket for the life of that socket, and nothing else:
	 * it is not an identity (`author.key` is), it is not durable across a
	 * reconnect, and a client may not choose it. Drawn at random and re-drawn on
	 * a collision with a live socket, so two peers can never share a roster row.
	 */
	#nextPeerId(): number {
		const taken = new Set(
			this.state.getWebSockets().map((ws) => readAttachment(ws).peerId),
		);
		for (;;) {
			const candidate = Math.floor(Math.random() * 2 ** 31) + 1;
			if (!taken.has(candidate)) return candidate;
		}
	}

	async #appDraftRequest(request: Request): Promise<Response> {
		if (request.method !== "POST") return new Response(null, { status: 405 });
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
		await this.#authority.seed(new Map(base.seed.files), canonical);
		const before = await this.#authority.snapshot();
		if (
			before.canonical.revisionId !== canonical.revisionId ||
			before.canonical.revision > canonical.revision
		)
			return new Response(null, { status: 409 });
		if (before.canonical.revision < canonical.revision) {
			const adopted = await this.#authority.adoptCanonical({
				canonical,
				files: new Map(base.seed.files),
				author: identity,
				force: false,
			});
			if (!adopted.ok) return new Response(null, { status: 409 });
			if (adopted.effect !== "current")
				this.#broadcast({ t: "canonical", canonical: adopted.canonical });
		}
		const result =
			submit?.t === "submit"
				? await this.#authority.submit(submit.submission, identity)
				: undefined;
		const snapshot = await this.#authority.snapshot();
		return Response.json({
			...(result ? { result } : {}),
			snapshot: {
				position: snapshot.position,
				canonical: snapshot.canonical,
				files: Object.fromEntries(snapshot.content),
			},
		});
	}

	async webSocketMessage(
		ws: CollabSocket,
		message: ArrayBuffer | string,
	): Promise<void> {
		// Reject before parsing; an uncorrelated error is followed by a 1009 close.
		if (typeof message !== "string") return;
		if (isOversizedMessage(new TextEncoder().encode(message).byteLength)) {
			this.#send(ws, {
				t: "error",
				id: null,
				message: `Collaboration message exceeds the ${MAX_MESSAGE_BYTES}-byte limit. Reduce the document size and reconnect.`,
			});
			ws.close(1009, "Collaboration message too large.");
			return;
		}
		const frame = parseClientFrame(message);
		if (!frame) return;
		await this.#repositoryCandidate.load();
		if (
			this.#repositoryCandidate.descriptor ||
			readAttachment(ws).repositoryAccess
		)
			await this.#revalidateRepositorySockets();
		const { peerId, identity, repositoryAccess } = readAttachment(ws);
		if (!identity) return;
		if (this.#repositoryCandidate.descriptor && !repositoryAccess) {
			ws.serializeAttachment({ peerId, identity: null });
			this.#presence.delete(peerId);
			ws.close(4003, "Repository scope required");
			return;
		}
		if (repositoryAccess && (frame.t === "canonical" || frame.t === "ground")) {
			this.#send(ws, {
				t: "error",
				id: frame.id,
				message: "Repository candidates retain their immutable base",
			});
			return;
		}

		if (
			frame.t === "live.join" ||
			frame.t === "live.ops" ||
			frame.t === "live.stamp" ||
			frame.t === "live.leave"
		) {
			await this.#liveFrame(ws, frame);
			return;
		}
		if (frame.t === "presence") {
			this.#presence.set(
				peerId,
				sanitizeCollabPresenceState(frame.state, identity),
			);
			this.#broadcastPresence();
			return;
		}
		if (frame.t === "base") {
			try {
				if (frame.seed && !repositoryAccess) {
					await this.#authority.seed(new Map(frame.seed.files), {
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
				const snapshot = await this.#authority.snapshot();
				this.#send(ws, {
					t: "base",
					id: frame.id,
					generation: snapshot.position.generation,
					revision: snapshot.position.revision,
					files: contentToFiles(snapshot.content),
					canonical: snapshot.canonical,
				});
			} catch (error) {
				this.#send(ws, {
					t: "error",
					id: frame.id,
					message: (error as Error).message,
				});
			}
			return;
		}
		if (frame.t === "canonical") {
			// The authority owns the decision — unedited rooms carry forward, edited
			// ones are refused until the user forces it — and expresses an adoption
			// as one server-authored row, which reaches every socket through the
			// ordinary `#broadcastRow` path.
			const result = await this.#authority.adoptCanonical({
				canonical: {
					revision: frame.offer.revision,
					revisionId: frame.offer.revisionId,
				},
				files: new Map(frame.offer.files),
				author: identity,
				force: frame.force === true,
			});
			this.#send(ws, {
				t: "canonicalResult",
				id: frame.id,
				outcome: result.ok ? result.effect : result.code,
				canonical: result.canonical,
			});
			// Every socket learns a moved grounding, or a peer keeps pinning its
			// commits to a canonical revision this room has left behind.
			if (result.ok && result.effect !== "current") {
				this.#broadcast({ t: "canonical", canonical: result.canonical });
			}
			return;
		}
		if (frame.t === "ground") {
			// A claim about a commit this client just made: "the room's content at
			// this stream position became canonical revision N". The authority
			// verifies it against its own stream and refuses anything else, so a peer
			// cannot use it to relabel a colleague's unsaved edits as committed. See
			// `OtAuthority.groundCanonical`.
			const result = await this.#authority.groundCanonical({
				canonical: {
					revision: frame.offer.revision,
					revisionId: frame.offer.revisionId,
				},
				files: new Map(frame.offer.files),
				at: frame.at,
			});
			this.#send(ws, {
				t: "canonicalResult",
				id: frame.id,
				outcome: result.ok ? result.effect : result.code,
				canonical: result.canonical,
			});
			// The same broadcast an adoption sends, for the same reason: a grounding
			// that moved the stamp must reach every socket, or a peer keeps pinning
			// its commits to a canonical revision this room has left behind.
			if (result.ok && result.effect !== "current") {
				this.#broadcast({ t: "canonical", canonical: result.canonical });
			}
			return;
		}
		// A submission. The authority owns validation, ordering, and the
		// broadcast; the room only supplies the transport-verified author, which
		// is never anything the client asserted.
		if (repositoryAccess) {
			try {
				this.#repositoryCandidate.validateSubmission(frame.submission);
			} catch (error) {
				this.#send(ws, {
					t: "error",
					id: frame.id,
					message: (error as Error).message,
				});
				return;
			}
		}
		const result = await this.#authority.submit(frame.submission, identity);
		this.#send(ws, { t: "result", id: frame.id, result });
	}

	/**
	 * The workspace's own read and edit check for one file, asked of the API
	 * with the socket's verified user. `null` when the user may not open it, or
	 * the file is not in this workspace.
	 */
	async #outputRole(
		access: NonNullable<SocketAttachment["access"]>,
		outputId: string,
	): Promise<"use" | "build" | null> {
		if (!this.env.API_SERVICE) return null;
		try {
			const response = await serviceBindingFetch(this.env.API_SERVICE)(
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
			const body = (await response.json()) as {
				roles?: Record<string, unknown>;
			};
			const role = body.roles?.[access.userId];
			return role === "use" || role === "build" ? role : null;
		} catch {
			return null;
		}
	}

	/** Stop following a file this socket may no longer read or edit. */
	#liveRevoked(ws: CollabSocket, outputId: string, message: string): void {
		const attachment = readAttachment(ws);
		ws.serializeAttachment({
			...attachment,
			live: (attachment.live ?? []).filter((id) => id !== outputId),
		} satisfies SocketAttachment);
		this.#send(ws, { t: "live.closed", outputId, message });
	}

	async #liveFrame(ws: CollabSocket, frame: CollabLiveClientFrame) {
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
			this.#liveRevoked(
				ws,
				frame.outputId,
				"Live editing needs a signed-in workspace member.",
			);
			return;
		}
		const author = identity.key;
		if (frame.t === "live.join") {
			// Following a file needs the same read access as opening it.
			const role = await this.#outputRole(access, frame.outputId);
			if (!role) {
				this.#liveRevoked(ws, frame.outputId, "You cannot open this file.");
				return;
			}
			try {
				const view = await this.#live.join(frame.outputId, frame.offer);
				const current = readAttachment(ws);
				if (!current.identity) return;
				if (!current.live?.includes(frame.outputId))
					ws.serializeAttachment({
						...current,
						live: [...(current.live ?? []), frame.outputId].slice(-16),
					} satisfies SocketAttachment);
				this.#send(ws, {
					t: "live.state",
					id: frame.id,
					outputId: frame.outputId,
					view,
				});
			} catch (error) {
				this.#send(ws, {
					t: "error",
					id: frame.id,
					message: (error as Error).message,
				});
			}
			return;
		}
		if (!following) {
			this.#liveRevoked(ws, frame.outputId, "Open the file again to edit it.");
			return;
		}
		// Every change needs edit access. A permission confirmed moments ago is
		// reused while someone types; a revoked one ends the subscription.
		const key = `${access.userId}\n${frame.outputId}`;
		const confirmed = this.#liveEditors.get(key) ?? 0;
		if (Date.now() - confirmed > LIVE_EDIT_ACCESS_REUSE_MS) {
			const role = await this.#outputRole(access, frame.outputId);
			if (role !== "build") {
				this.#liveEditors.delete(key);
				// Someone who may still read the file keeps following it.
				if (!role)
					this.#liveRevoked(ws, frame.outputId, "You cannot open this file.");
				if (frame.t === "live.ops")
					this.#send(ws, {
						t: "error",
						id: frame.id,
						message: "You can no longer edit this file.",
					});
				return;
			}
			this.#liveEditors.set(key, Date.now());
		}
		if (frame.t === "live.stamp") {
			const doc = await this.#live.stamp(frame.outputId, frame);
			if (doc)
				this.#broadcastLive(frame.outputId, {
					t: "live.stamp",
					outputId: frame.outputId,
					revision: doc.revision,
					revisionId: doc.revisionId,
					savedSeq: doc.savedSeq,
				});
			return;
		}
		const applied = await this.#live.apply(
			frame.outputId,
			frame.ops,
			author,
			Date.now(),
		);
		if (!applied) {
			this.#liveRevoked(ws, frame.outputId, "Open the file again to edit it.");
			return;
		}
		this.#send(ws, {
			t: "live.result",
			id: frame.id,
			outputId: frame.outputId,
			seq: applied.seq,
			results: applied.results,
		});
		if (applied.changes.length > 0 || applied.recoveries)
			this.#broadcastLive(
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
	#broadcastLive(
		outputId: string,
		frame: CollabServerFrame,
		exclude?: CollabSocket,
	): void {
		const payload = encodeFrame(frame);
		for (const ws of this.state.getWebSockets()) {
			if (ws === exclude) continue;
			const attachment = readAttachment(ws);
			if (!attachment.identity || !attachment.live?.includes(outputId))
				continue;
			try {
				ws.send(payload);
			} catch {
				// A dying socket; its close handler cleans up.
			}
		}
	}

	async webSocketClose(ws: CollabSocket): Promise<void> {
		this.#forget(ws);
	}

	async webSocketError(ws: CollabSocket): Promise<void> {
		this.#forget(ws);
	}

	#forget(ws: CollabSocket): void {
		const { peerId } = readAttachment(ws);
		if (this.#presence.delete(peerId)) this.#broadcastPresence(ws);
	}

	#broadcastRow(row: CodeChangeRow): void {
		// Every socket, the submitter's included: a client recognizes its own row
		// by the `submission` echo and retires the matching pending edit on it.
		// See the own-echo path in `./ot/client`.
		this.#broadcast({ t: "row", row });
	}

	#broadcastPresence(exclude?: CollabSocket): void {
		this.#broadcast({ t: "presence", peers: [...this.#presence] }, exclude);
	}

	#broadcast(frame: CollabServerFrame, exclude?: CollabSocket): void {
		const payload = encodeFrame(frame);
		for (const ws of this.state.getWebSockets()) {
			if (ws === exclude) continue;
			if (!readAttachment(ws).identity) continue;
			try {
				ws.send(payload);
			} catch {
				// A socket torn down mid-broadcast; its close handler cleans up.
			}
		}
	}

	#send(ws: CollabSocket, frame: CollabServerFrame): void {
		if (!readAttachment(ws).identity) return;
		try {
			ws.send(encodeFrame(frame));
		} catch {
			// Same: a dying socket is the close handler's problem, not this path's.
		}
	}
}
