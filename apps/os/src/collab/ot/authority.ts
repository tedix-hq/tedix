/**
 * The server-side OT authority loop: the single ordering point for a document's uncommitted edits.
 * Adapted and modified from Cloudflare OS under Apache-2.0; see
 * `THIRD_PARTY_NOTICES.md`.
 *
 * Clients submit changes against whatever revision they last saw; this module transforms each
 * submission onto the current head, appends it to the revision stream, and broadcasts the accepted
 * row. `./code-change` owns the algebra; this module owns the *ingestion order* and the atomicity
 * of one accept. Storage, the broadcast sink, the clock and the digest are injected
 * (`OtAuthorityDeps`), so the loop is unit-testable without a runtime.
 *
 * Design rationale and history: `decisions/ot-authority.md` (why a DO and not D1, the
 * materialize/retire/prune ladder, the base-move hazard, canonical grounding, why grounding is a
 * third verb). The invariants below stay here because breaking one is silent.
 *
 * Invariants:
 *  - The base moves only inside `applySubmissionSynchronously`, in the same await-free span that
 *    appends the row that caused it, so the base can never move without the revision counter moving
 *    with it. `OtPrefetch.baseRevision` is re-checked against `state.materialized` regardless.
 *  - `StoredBase` is self-describing: it carries the revision it already includes, so
 *    `base + rows after base.revision` cannot be assembled wrong. Never infer the watermark from
 *    separately-read state.
 *  - Retired rows stay in the transform window. Materialization removes rows from the content fold,
 *    not from the window; deleting what was folded silently breaks any client that was briefly
 *    offline. "Retired" is exactly `revision <= materialized` (single generation, prefix absorption).
 *  - Pruning drops a contiguous prefix only, so the window stays gapless and `rowsSinceRevision`
 *    stays a slice. A submission based before the surviving window is rejected `stream-gone`.
 *  - The stream is always grounded on one canonical revision and the room records which
 *    (`StoredCanonical`). A commit's compare-and-swap pins to that stamp, never to whatever the
 *    canonical store reports at commit time — that substitution is silent data loss.
 *  - Every `*Synchronously` span contains no `await`; `authority.test.ts` asserts it from source.
 *  - Single generation: `generation` is carried end to end but never bumped.
 *  - Everything the loop needs is durable and rehydrated once per wake by `#load()`; there is no
 *    in-memory timer and no in-memory subscriber list.
 */

import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { CollabVerifiedIdentity } from "../presence";
import type { CodeContent } from "./code-change";
import {
	BASE_KEY,
	CANONICAL_KEY,
	CLIENT_PREFIX,
	type ClientRecord,
	META_KEY,
	ROW_PREFIX,
	type StoredCanonical,
	UNGROUNDED,
	clientKey,
	parseStoredBase,
	parseStoredCanonical,
} from "./ot-stored-rows";
import {
	adoptCanonicalSynchronously,
	applySubmissionSynchronously,
	groundCanonicalSynchronously,
	type PreparedSubmission,
	reject,
	rowsSinceRevision,
	seedSynchronously,
} from "./ot-synchronous-ops";
import {
	digestInput,
	foldRows,
	validateSubmissionShape,
} from "./ot-validation";
import {
	type CodeChangeRow,
	type CodeChangeSubmission,
	parseCodeChangeRow,
	type StreamPosition,
} from "./wire";

/** The public shape of that stamp: which canonical revision, by number and immutable id. */
export interface CanonicalStamp {
	revision: number;
	revisionId: string | null;
}

/** How many times the loop re-resolves after its prefetch went stale before giving up. */
const MAX_RESOLVE_ATTEMPTS = 4;

// =======================================================================================
// Injected dependencies

/** The DO-storage surface the authority uses. Narrower than `CollabStorage` in `../collab-access.ts`. */
export interface OtAuthorityStorage {
	get<T>(key: string): Promise<T | undefined>;
	list<T>(options: { prefix: string }): Promise<Map<string, T>>;

	/**
	 * Enqueue a write. Called from inside the synchronous span and deliberately not awaited there:
	 * a Durable Object enqueues the write synchronously and its output gate holds every outbound
	 * message until the write commits, so a broadcast can never escape ahead of the durable row.
	 */
	put(key: string, value: unknown): Promise<void>;

	/**
	 * Enqueue a delete. Called from inside the synchronous span and deliberately not awaited there,
	 * for the same reason as `put`. Used only by `pruneRetiredRows`, and only for rows the base
	 * already contains.
	 */
	delete(key: string): Promise<void>;
}

export interface OtAuthorityDeps {
	storage: OtAuthorityStorage;

	/**
	 * Deliver one accepted row to subscribers. Called synchronously; must not throw.
	 *
	 * The row is the same object the stream holds and stores, not a copy, so it is handed over
	 * frozen. Its `change` subtree is shared and must be treated as read-only, like every change in
	 * this stack (`./code-change`); a sink that needs to alter a row builds its own.
	 */
	broadcast(row: CodeChangeRow): void;

	/** Wall clock, in epoch milliseconds. */
	now(): number;

	/** Optional room policy; throwing refuses the transformed result before any row is appended. */
	validateContent?: (content: CodeContent) => void;

	/** Content digest for dedupe. Defaults to SHA-256 hex. */
	digest?: (input: string) => Promise<string>;
}

// =======================================================================================
// Results

/** Why a submission was refused. Every code is a client-visible outcome, never an internal bug. */
export type CodeChangeRejection =
	/** Failed schema or content validation: the change is not well-formed against the document. */
	| "malformed"
	/** Seq gap, seq reuse with different content, or an unknown session claiming `seq > 1`. */
	| "sequence"
	/**
	 * The claimed `(generation, revision)` is not resolvable at head: another generation, a revision
	 * that never existed, or one pruned past the retention horizon. Rebuild from a fresh seed.
	 */
	| "stream-gone"
	/** The live row window is full; a fail-safe that is unreachable in normal operation, and why:
	 * see `MAX_STREAM_ROWS`. */
	| "capacity"
	/** The stream kept moving under the loop's prefetch. Retryable as-is. */
	| "busy";

export type CodeChangeSubmitResult =
	| (StreamPosition & {
			ok: true;
			/** True when this was a recognized retry, acknowledged without re-applying. */
			duplicate: boolean;
	  })
	| { ok: false; code: CodeChangeRejection; message: string };

/**
 * What an offer of a newer canonical revision did, and the grounding stamp that is in force
 * afterwards either way — so a caller that was refused still learns which revision its commits must
 * be pinned to.
 *
 *   - `adopted`  — the room was unedited (or the caller forced it): the difference landed as one
 *                  server-authored row and the stamp moved with it.
 *   - `repaired` — the room's content already equalled the offered revision byte for byte, so only
 *                  the stamp moved. Nothing was written to the document and nothing can be lost.
 *   - `current`  — the offer was not newer than the stamp already in force; nothing happened.
 *   - `edited`   — the room holds real edits the offer would destroy. Refused, deliberately: this
 *                  is the state a user must resolve, not one the server may resolve for them.
 */
export type CanonicalAdoptResult =
	| {
			ok: true;
			effect: "adopted" | "repaired" | "current";
			canonical: CanonicalStamp;
	  }
	| {
			ok: false;
			code: "edited" | "malformed" | "stream-gone" | "busy";
			message: string;
			canonical: CanonicalStamp;
	  };

// =======================================================================================
// In-memory state

/**
 * The rehydrated stream. Owned by one `OtAuthority` instance; mutated only inside the synchronous
 * spans. Exported so those spans can be property-tested directly.
 *
 * The window invariant, which everything below relies on:
 *
 *     windowBase <= materialized <= revision
 *     windowBase + rows.length === revision
 *     rows[i].revision === windowBase + i + 1
 *
 * `rows` is the transform window and holds retired rows too, so it is gapless but no longer starts
 * at revision 1: pruning drops a prefix and moves `windowBase` with it. Rows at or below
 * `materialized` are retired — already inside the base, excluded from the content fold, still
 * available to transform against.
 */
export interface OtStreamState {
	generation: number;
	revision: number;
	rows: CodeChangeRow[];

	/** The revision immediately before `rows[0]`; equal to `revision` when the window is empty. */
	windowBase: number;

	/** The revision the durable base already includes. See `StoredBase`. */
	materialized: number;

	/**
	 * Serialized size, in UTF-16 code units, of the live rows' changes — the running total
	 * `MATERIALIZE_BUDGET_UNITS` is compared against. Reset to 0 by materialization, recomputed over
	 * the live rows on a wake.
	 */
	liveChangeUnits: number;

	/** Which canonical revision this room represents, and where it was last equal to it. */
	canonical: StoredCanonical;

	clients: Map<string, ClientRecord>;
}

/** What the synchronous span was entitled to assume when its prefetch ran. */
export interface OtPrefetch {
	generation: number;
	revision: number;

	/**
	 * The `StoredBase.revision` the content below was folded from. Re-checked against
	 * `state.materialized` in the span: see property (1) in this file's header.
	 */
	baseRevision: number;

	/**
	 * The base's own files, exactly as the read returned them — the fold's starting point, kept so a
	 * span that needs the content at a revision other than head (`groundCanonicalSynchronously`) can
	 * re-fold from the same instant's base instead of reading storage inside the span.
	 */
	baseFiles: [string, string][];

	/**
	 * The content at `(generation, revision)`, or `null` when the stored base and the retained row
	 * window do not bridge — a corrupt rehydration, never a race (see `#prefetchContent`).
	 */
	content: CodeContent | null;
}

/** What `adoptCanonical` has established before entering its span. Exported for direct span tests. */
export interface PreparedAdoption {
	/** The canonical revision being offered. */
	canonical: CanonicalStamp;

	/** That revision's content, as the offering client read it from the canonical store. */
	files: CodeContent;

	/** The transport-verified identity the resulting server-authored row is attributed to. */
	author: CollabVerifiedIdentity;

	/** The user has explicitly chosen to replace an edited room's content. Never defaulted true. */
	force: boolean;
}

/**
 * What `groundCanonical` has established before entering its span: a claim, and the whole point of
 * the span is that the claim is checked against the stream rather than believed.
 */
export interface PreparedGrounding {
	/** The canonical revision the caller says it just wrote. */
	canonical: CanonicalStamp;

	/** That revision's content, as the caller committed it. */
	files: CodeContent;

	/**
	 * The stream position the caller says that content came from. Validated, never trusted: the
	 * span folds the stream to `at.revision` and refuses unless the result equals `files` exactly.
	 */
	at: StreamPosition;
}

/**
 * One consistent read of everything the base handshake hands a joining client: where the stream is,
 * what it says there, and which canonical revision that is.
 *
 * One snapshot, not three reads. The handshake used to call `head()`, `content()` and `canonical()`
 * and assemble the answer from whatever each returned; every one of those resolves on a microtask
 * and `content()` yields on a storage read, so the three could describe three different instants —
 * content at revision 2 stamped revision 1, or post-adoption content stamped with the pre-adoption
 * grounding. A client that applies a row it already has throws out of `OtClient` rather than
 * diverging quietly, which is the good outcome of a bad handshake, not a defence against one.
 */
export interface OtRoomSnapshot {
	position: StreamPosition;
	content: CodeContent;
	canonical: CanonicalStamp;
}

// =======================================================================================
// The authority

/**
 * One document's change-stream authority. Construct one per Durable Object instance; it rehydrates
 * lazily on first use and holds the stream in memory for the life of the wake.
 */
export class OtAuthority {
	#state?: Promise<OtStreamState>;

	/**
	 * Whether this wake has already written the base. Two concurrent `seed` calls both issue their
	 * hoisted read before either writes, so neither read can report the other's base however
	 * promptly it commits — and without this flag both would write, each with a different base, and
	 * both would answer `seeded: true`. The stream re-check in the span does not cover it: no row
	 * has landed yet in that race. It is in-memory only because it guards a race between two calls
	 * on one instance; across a wake, the durable read is authoritative.
	 */
	#baseWritten = false;

	constructor(private readonly deps: OtAuthorityDeps) {}

	/**
	 * Seed the stream's base content. Idempotent and refused once anything has been accepted: the
	 * base is what every row transforms on top of, so replacing it under a live stream would
	 * silently redefine what every accepted row meant.
	 *
	 * Runs the same prefetch-then-synchronous-span discipline as `submit`: the storage read is
	 * hoisted, and the decision plus the write happen in `seedSynchronously` with no await between
	 * them. See that function for why the guard cannot be left on the other side of the read.
	 */
	async seed(
		base: CodeContent,
		canonical: CanonicalStamp,
	): Promise<{ seeded: boolean }> {
		const state = await this.#load();
		const existing = await this.deps.storage.get<unknown>(BASE_KEY);

		// ==== synchronous span: no await from here through the base write ====
		const outcome = seedSynchronously(
			state,
			this.deps,
			base,
			canonical,
			existing !== undefined || this.#baseWritten,
		);
		if (outcome.seeded) this.#baseWritten = true;
		return outcome;
	}

	/** Which canonical revision this room represents. `revision` 0 means it is not grounded yet. */
	async canonical(): Promise<CanonicalStamp> {
		const state = await this.#load();
		return {
			revision: state.canonical.revision,
			revisionId: state.canonical.revisionId,
		};
	}

	/**
	 * Offer the room a newer canonical revision.
	 *
	 * Runs the same prefetch-then-synchronous-span discipline as `submit`, including its
	 * re-resolve loop: the content the difference is computed from is prefetched, and the decision
	 * plus every write happen in `adoptCanonicalSynchronously` with no await between them.
	 */
	async adoptCanonical(
		prepared: PreparedAdoption,
	): Promise<CanonicalAdoptResult> {
		const state = await this.#load();
		for (let attempt = 0; ; attempt += 1) {
			const prefetched = await this.#prefetchContent(state);

			// ==== synchronous span: no await from here through the row write ====
			const outcome = adoptCanonicalSynchronously(
				state,
				this.deps,
				prepared,
				prefetched,
			);
			if (outcome !== "retry") return outcome;
			if (attempt + 1 >= MAX_RESOLVE_ATTEMPTS) {
				return {
					ok: false,
					code: "busy",
					message: "The room is changing too quickly; please retry.",
					canonical: {
						revision: state.canonical.revision,
						revisionId: state.canonical.revisionId,
					},
				};
			}
		}
	}

	/**
	 * Re-ground the room on a canonical revision the caller says it just committed from a named
	 * stream position. Moves the grounding stamp and writes nothing else.
	 *
	 * The claim is verified, not believed: `groundCanonicalSynchronously` folds the stream to the
	 * claimed position and refuses unless the content there is byte-for-byte the revision named.
	 * See that function for why a peer cannot forge one, and the file header for why this verb
	 * exists at all instead of being folded into `adoptCanonical`.
	 *
	 * No re-resolve loop, unlike `submit` and `adoptCanonical`, and that is deliberate rather than
	 * an omission: this span appends nothing at head and reads a historical fact that cannot move
	 * (see its note). Retrying a room that is being typed in fast — which is exactly the room this
	 * verb exists for — would turn a decidable question into `busy`.
	 */
	async groundCanonical(
		prepared: PreparedGrounding,
	): Promise<CanonicalAdoptResult> {
		const state = await this.#load();
		const prefetched = await this.#prefetchContent(state);

		// ==== synchronous span: no await from here through the stamp write ====
		const outcome = groundCanonicalSynchronously(
			state,
			this.deps,
			prepared,
			prefetched,
		);
		if (outcome !== "retry") return outcome;
		return {
			ok: false,
			code: "busy",
			message: "The room is changing too quickly; please retry.",
			canonical: {
				revision: state.canonical.revision,
				revisionId: state.canonical.revisionId,
			},
		};
	}

	/**
	 * Everything the base handshake answers with, read at one instant: the stream position, the
	 * content there, and which canonical revision that content is.
	 *
	 * There is exactly one `await` after rehydration, and everything that describes the room is
	 * taken in its synchronous continuation. Assembling the same answer from `head()`, `content()`
	 * and `canonical()` cannot state that: each resolves separately, so the three may describe three
	 * different instants and the client is handed a base whose stamp does not name its bytes.
	 *
	 * Throws only when the stored base and the retained row window do not bridge — a corrupt
	 * rehydration, not a race. See `content()`.
	 */
	async snapshot(): Promise<OtRoomSnapshot> {
		const state = await this.#load();
		const stored = await this.deps.storage.get<unknown>(BASE_KEY);
		// ==== synchronous continuation: base, window, position and grounding at one instant ====
		const prefetched = prefetchFrom(state, stored);
		if (prefetched.content === null) {
			throw new Error(
				"The room's stored base and retained row window do not bridge; the stream must be rebuilt.",
			);
		}
		return {
			position: {
				generation: prefetched.generation,
				revision: prefetched.revision,
			},
			content: new Map(prefetched.content),
			canonical: {
				revision: state.canonical.revision,
				revisionId: state.canonical.revisionId,
			},
		};
	}

	/** The current stream head. */
	async head(): Promise<StreamPosition> {
		const state = await this.#load();
		return { generation: state.generation, revision: state.revision };
	}

	/**
	 * The document's current content: the base with every live row applied. Retired rows are already
	 * inside the base, so folding them again would double-apply them.
	 *
	 * Throws only when the stored base and the retained row window do not bridge — a corrupt
	 * rehydration, not a race (see `#prefetchContent`). There is no content to return in that case
	 * and inventing one would be the silent divergence this module exists to prevent.
	 */
	async content(): Promise<CodeContent> {
		return (await this.snapshot()).content;
	}

	/**
	 * The rows a subscriber at `position` has not seen — what a reconnecting client asks for. `null`
	 * when the position is not resolvable (another generation, or a revision that never existed), in
	 * which case the client must reseed rather than replay.
	 */
	async rowsSince(position: StreamPosition): Promise<CodeChangeRow[] | null> {
		const state = await this.#load();
		if (position.generation !== state.generation) return null;
		if (position.revision > state.revision) return null;
		return rowsSinceRevision(state, position.revision);
	}

	/**
	 * Ingest one client submission. `author` is the transport-verified identity of the submitter —
	 * `author.key` is the authenticated principal the dedupe record is scoped to, and the client's
	 * `clientId` is never trusted as identity.
	 *
	 * The ingestion order, in full:
	 *   (a) schema-validate the change — before any transform, because transformation is structural
	 *       and must never see malformed input;
	 *   (b) dedupe by (user, clientId, seq) — before anything that can reject the base;
	 *   (c) resolve the claimed revision position;
	 *   (d) transform over the rows accepted since it;
	 *   (e) content-validate the transformed change;
	 *   (f) apply, append, broadcast;
	 *   (g) materialize the window into the base once it has grown enough, then prune retired rows
	 *       that have outlived the retention horizon.
	 * Steps (b) through (g) run in one synchronous span; see `applySubmissionSynchronously`.
	 */
	async submit(
		submission: CodeChangeSubmission,
		author: CollabVerifiedIdentity,
	): Promise<CodeChangeSubmitResult> {
		const state = await this.#load();

		// ---- (a) Schema-validate, before any transform -------------------------------------
		const invalid = validateSubmissionShape(submission);
		if (invalid !== null) return reject("malformed", invalid);

		const prepared: PreparedSubmission = {
			submission,
			author,
			digest: await (this.deps.digest ?? sha256Hex)(digestInput(submission)),
			recordKey: clientKey(author.key, submission.clientId),
		};

		for (let attempt = 0; ; attempt += 1) {
			// The prefetch. Everything async the span needs is gathered here, never inside it.
			const prefetched = await this.#prefetchContent(state);

			// ==== synchronous span: no await from here through the row write ====
			const outcome = applySubmissionSynchronously(
				state,
				this.deps,
				prepared,
				prefetched,
			);
			if (outcome !== "retry") return outcome;
			// The stream moved while the prefetch awaited. Re-resolve against fresh state rather
			// than failing a submission that is still perfectly transformable.
			if (attempt + 1 >= MAX_RESOLVE_ATTEMPTS) {
				return reject(
					"busy",
					"The room is changing too quickly; please retry.",
				);
			}
		}
	}

	/** Rehydrate the stream from DO storage exactly once per wake. Single-flight, like `../room.ts`. */
	#load(): Promise<OtStreamState> {
		this.#state ??= (async () => {
			const { storage } = this.deps;
			const [meta, storedBase, storedCanonical, storedRows, storedClients] =
				await Promise.all([
					storage.get<StreamPosition>(META_KEY),
					storage.get<unknown>(BASE_KEY),
					storage.get<unknown>(CANONICAL_KEY),
					storage.list<unknown>({ prefix: ROW_PREFIX }),
					storage.list<ClientRecord>({ prefix: CLIENT_PREFIX }),
				]);
			// The base is read here, not inferred, because it carries the materialization watermark:
			// after a wake there is no other record of which rows are retired, and guessing would
			// either double-apply a folded row or drop a live one.
			const base = parseStoredBase(storedBase);
			const baseRevision = base?.revision ?? 0;

			const rows: CodeChangeRow[] = [];
			// The window no longer starts at revision 1: pruning drops a prefix. Take the first
			// decodable row's revision as the window's origin and require contiguity from there.
			let windowBase = -1;
			for (const key of [...storedRows.keys()].sort()) {
				// A row that no longer decodes is a corrupt record. Stop the window there rather
				// than transforming across the hole: `rowsSinceRevision` then refuses every
				// submission based at or before it, which is a rebuild, not a divergence.
				const row = parseCodeChangeRow(storedRows.get(key));
				if (row === null) break;
				if (windowBase < 0) windowBase = row.revision - 1;
				if (row.revision !== windowBase + rows.length + 1) break;
				rows.push(row);
			}
			// With no rows at all the meta record is the only surviving head -- which is the normal
			// state for a fully materialized, fully pruned room, not an error.
			if (windowBase < 0) windowBase = meta?.revision ?? 0;
			// The rows are otherwise authoritative for the head: a row is written in the same
			// synchronous step as the meta record, so they cannot disagree, and truncating to the
			// decodable prefix must move the head with them.
			let revision = windowBase + rows.length;

			// The base and the window must bridge: `windowBase <= baseRevision <= revision`. A base
			// ahead of the window means the rows between them are gone while still live, and a
			// window that starts above the base means the same thing from the other side; trusting
			// either would transform a submission over rows the base already contains and apply
			// them twice. Neither is reachable in operation -- pruning only ever drops rows the base
			// contains, and the base moves in the same atomic step as the row it absorbs -- so this
			// is a corrupt-storage guard: fall back to the base alone, which makes every stale
			// position reject with `stream-gone` and rebuild.
			if (windowBase > baseRevision || baseRevision > revision) {
				rows.length = 0;
				windowBase = baseRevision;
				revision = baseRevision;
			}

			let liveChangeUnits = 0;
			for (const row of rows) {
				if (row.revision > baseRevision) {
					liveChangeUnits += JSON.stringify(row.change).length;
				}
			}

			// A missing or corrupt grounding record reads as ungrounded rather than as "grounded at
			// something plausible": `revision: 0` is behind every real canonical revision, so the
			// surface blocks Commit and the room re-grounds through an ordinary adoption offer. An
			// `atRevision` ahead of the head needs no clamping -- it simply cannot equal
			// `state.revision`, so the room reads as edited, which is the safe side of that guess.
			return {
				generation: meta?.generation ?? 0,
				revision,
				rows,
				windowBase,
				materialized: baseRevision,
				liveChangeUnits,
				canonical: parseStoredCanonical(storedCanonical) ?? UNGROUNDED,
				clients: new Map(storedClients),
			};
		})();
		return this.#state;
	}

	/**
	 * The PREFETCH: the content the next submission will be validated and applied against, stamped
	 * with the stream position and the base revision it reflects.
	 *
	 * The stamp is taken after the read. Since the base became movable, stamping first and folding
	 * `rows[0 .. stamp.revision]` can re-apply rows a newer base already contains — content the
	 * server never had, assembled without a single check firing. Everything after the `await` is one
	 * synchronous continuation, so the base, the rows and the position are read at the same instant
	 * and the returned content is content at exactly that `(generation, revision)`. It can still go
	 * stale before the span runs, which is what the span's revalidation is for; it can no longer be
	 * internally inconsistent. See `decisions/ot-authority.md`.
	 *
	 * The fold starts at the base's own revision, so a base that moved is folded with the rows that
	 * actually follow it; `null` means the two do not bridge at all — corrupt storage, not a race.
	 * The base is re-read per submission because materialization moves it; nothing is memoized.
	 */
	async #prefetchContent(state: OtStreamState): Promise<OtPrefetch> {
		const stored = await this.deps.storage.get<unknown>(BASE_KEY);
		// ==== synchronous continuation: base, window, and stamp are read at one instant ====
		return prefetchFrom(state, stored);
	}
}

/**
 * The prefetch's synchronous half: everything after the storage read, in one continuation.
 *
 * Separated from the read so a caller that needs more than the content at one instant —
 * `snapshot`, which also needs the grounding stamp — can take all of it in the same continuation
 * as the fold, rather than assembling an answer from several independently-resolved reads.
 */
function prefetchFrom(state: OtStreamState, stored: unknown): OtPrefetch {
	const base = parseStoredBase(stored);
	const baseRevision = base?.revision ?? 0;
	const baseFiles = base?.files ?? [];
	const live =
		baseRevision > state.revision
			? null
			: rowsSinceRevision(state, baseRevision);
	return {
		generation: state.generation,
		revision: state.revision,
		baseRevision,
		baseFiles,
		content: live === null ? null : foldRows(new Map(baseFiles), live),
	};
}
