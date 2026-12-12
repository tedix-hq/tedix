// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.

/** The stream head: `{generation, revision}`. Absent until the first row lands. */
export const META_KEY = "ot:meta";

/** The content every live row folds on top of. Written by `seed()` and moved by materialization. */
export const BASE_KEY = "ot:base";

/**
 * Which canonical revision the room is grounded on. Written by `seed()` and moved by `adopt()`;
 * never by materialization. See `StoredCanonical`.
 */
export const CANONICAL_KEY = "ot:canonical";

/** One accepted row per key, `ot:row:<zero-padded revision>` — lexicographic order is revision order. */
export const ROW_PREFIX = "ot:row:";

/** One dedupe record per (authenticated user, client session). See `ClientRecord`. */
export const CLIENT_PREFIX = "ot:client:";

const REVISION_KEY_WIDTH = 12;

export function rowKey(revision: number): string {
	return `${ROW_PREFIX}${String(revision).padStart(REVISION_KEY_WIDTH, "0")}`;
}

/**
 * The dedupe record's key. The authenticated user's key is opaque and may contain any character,
 * including the separator, so it is length-prefixed: `ot:client:<len>:<userKey>:<clientId>` cannot
 * be ambiguous, and two distinct users therefore cannot collide onto one record. (`clientId` needs
 * no such treatment — `CODE_CHANGE_CLIENT_ID_PATTERN` excludes the separator.)
 */
export function clientKey(userKey: string, clientId: string): string {
	return `${CLIENT_PREFIX}${userKey.length}:${userKey}:${clientId}`;
}

/**
 * The durable base record: the content the live rows fold on top of, stamped with the revision it
 * already includes.
 *
 * Self-describing on purpose. Before materialization existed the base was written once by `seed()`
 * and could be a bare `[path, text][]`, with "the base is revision 0" left implicit. Once the base
 * moves, a bare file list is a value whose meaning depends on state read at a *different* instant —
 * precisely the shape of bug this module's span discipline exists to prevent. Carrying the
 * watermark inside the record makes `files + the rows after revision` a fold that cannot be
 * assembled wrong, whichever base a read happened to observe.
 */
export interface StoredBase {
	generation: number;

	/** The revision whose content `files` is. Rows at or below it are retired. */
	revision: number;

	files: [string, string][];
}

/**
 * Structurally decode a stored base, returning `null` for anything malformed — the same never-throws
 * discipline `./wire`'s decoders carry, for the same reason: a corrupt record must degrade the room
 * into a rebuild, not throw out of a storage read.
 */
export function parseStoredBase(value: unknown): StoredBase | null {
	try {
		if (typeof value !== "object" || value === null) return null;
		const record = value as Record<string, unknown>;
		const { generation, revision, files } = record;
		if (!Number.isSafeInteger(generation) || (generation as number) < 0) {
			return null;
		}
		if (!Number.isSafeInteger(revision) || (revision as number) < 0)
			return null;
		if (!Array.isArray(files)) return null;
		for (const entry of files) {
			if (!Array.isArray(entry) || entry.length !== 2) return null;
			if (typeof entry[0] !== "string" || typeof entry[1] !== "string") {
				return null;
			}
		}
		return {
			generation: generation as number,
			revision: revision as number,
			files: files as [string, string][],
		};
	} catch {
		return null;
	}
}

/**
 * Which canonical revision the room represents — the stamp a commit's compare-and-swap is pinned
 * to. Pinning to whatever the canonical store reports at commit time instead is silent data loss;
 * see `decisions/ot-authority.md` "Canonical grounding".
 *
 * `revision`/`revisionId` is the canonical revision the stream was grounded on (from `seed` or
 * `adopt`); `atRevision` is the stream position at which the room's content last equalled it.
 *
 * `atRevision` is the edited flag, in stream terms: `state.revision === atRevision` means nothing
 * has been accepted since grounding, so a newer canonical revision may be adopted with nothing to
 * lose; anything else means real edits exist and adoption must be user-driven. A byte-identical
 * offer is safe either way and moves the stamp alone.
 *
 * Separate from `StoredBase` on purpose: that is what lets `adopt` move the stamp without ever
 * rewriting the base — no second base-move hazard, and no read-modify-write across an await.
 */
export interface StoredCanonical {
	revision: number;
	revisionId: string | null;
	atRevision: number;
}

/** A room with no grounding yet: revision 0 is "no canonical revision", the same value a gadget with no revision commits against. */
export const UNGROUNDED: StoredCanonical = {
	revision: 0,
	revisionId: null,
	atRevision: 0,
};

/** Structurally decode the grounding record; `null` for anything malformed, like `parseStoredBase`. */
export function parseStoredCanonical(value: unknown): StoredCanonical | null {
	try {
		if (typeof value !== "object" || value === null) return null;
		const record = value as Record<string, unknown>;
		const { revision, revisionId, atRevision } = record;
		if (!Number.isSafeInteger(revision) || (revision as number) < 0)
			return null;
		if (!Number.isSafeInteger(atRevision) || (atRevision as number) < 0) {
			return null;
		}
		if (revisionId !== null && typeof revisionId !== "string") return null;
		return {
			revision: revision as number,
			revisionId: revisionId as string | null,
			atRevision: atRevision as number,
		};
	} catch {
		return null;
	}
}

/**
 * Per (authenticated user, client editing session) dedupe record: the last accepted seq, where it
 * landed, and a digest of what was accepted.
 *
 * Never pruned — deleted only with the room. Expiring them reopens a double-apply hole, and OT
 * (unlike a CRDT) does not tolerate double application.
 *
 * Scoped to the authenticated user, not to `clientId` alone: `clientId` rides the public broadcast
 * echo, so an unscoped record would let one collaborator consume another's next seq.
 *
 * Rationale: `decisions/ot-authority.md` "Dedupe records are never pruned".
 */
export interface ClientRecord {
	/** The last accepted submission's seq. Only `seq + 1` may continue the session. */
	seq: number;

	/** Where the last accepted submission landed, replayed verbatim to a retry. */
	generation: number;
	revision: number;

	/**
	 * Digest of the accepted submission's content. A same-seq retry must match it: acknowledging
	 * different content as "already applied" would silently strand a change the server never ran.
	 */
	digest: string;
}
