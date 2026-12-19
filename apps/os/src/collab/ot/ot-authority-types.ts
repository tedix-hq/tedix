// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.
import type { CollabVerifiedIdentity } from "../presence";
import type { CodeContent } from "./code-change";
import type { ClientRecord, StoredCanonical } from "./ot-stored-rows";
import type { CodeChangeRow, StreamPosition } from "./wire";

/** The public shape of that stamp: which canonical revision, by number and immutable id. */
export interface CanonicalStamp {
	revision: number;
	revisionId: string | null;
}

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
	 * `state.materialized` in the span: see the invariants in `./authority`.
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
