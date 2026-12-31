import type { OtBlockedState } from "@/collab/ot/client-delegate";
import type { OtEditSession } from "@/collab/ot/edit-session";
import type { StreamPosition } from "@/collab/ot/wire";
import type {
	CollabLocation,
	CollabParticipant,
	CollabSelection,
} from "@/collab/presence";
import type { CollabCanonicalStamp } from "@/collab/protocol";

export type CollabDocStatus = "connecting" | "connected" | "disconnected";

/** One canonical revision as the surface loaded it: which revision, and what it says. */
export type CollabDocCanonical = {
	text: string;
	/** Whole file map for a code proposal; ordinary documents keep using `text`. */
	files?: Record<string, string>;
	revision: number;
	revisionId: string | null;
};

/**
 * What a commit was written from: the exact text, and the stream position the room held it at.
 *
 * Taken synchronously, before the commit's round trip, and only from a client with nothing
 * unacknowledged — a position only describes text the server has agreed to. It is what
 * `groundCommit` later proves to the room, so the room can be re-grounded on the revision the
 * commit produced without anyone having to claim the document is unchanged.
 */
export type CollabCommitBasis = {
	text: string;
	files?: [string, string][];
	position: StreamPosition;
};

export type UseCollabDocInput = (
	| { workspaceId: string; workItemId?: never }
	| { workItemId: string; workspaceId?: never }
) & {
	docKey: string;
	/** Rich-text file room, with its own channel for this mounted editor. */
	document?: { outputId: string; channelKey: string };
	enabled: boolean;
	/**
	 * The canonical revision the surface has loaded, and its text.
	 *
	 * It does two jobs, both server-decided. A room with no base yet is seeded
	 * from it on the `base` handshake — the first offer establishes the base and
	 * later ones are ignored, so this is safe to send on every connect and from
	 * every peer. An already-grounded room whose canonical revision is older is
	 * offered this one (`adoptCanonical`): an unedited room carries forward
	 * automatically, an edited one is refused and `recoveryRequired` goes true.
	 *
	 * `null` while the surface has not loaded canonical truth — the socket is not
	 * opened until it has, so a room can never be seeded empty or ungrounded.
	 */
	canonical: CollabDocCanonical | null;
	location?: CollabLocation;
	/** Stop network activity while retaining the session text and any unsynced recovery copy. */
	paused?: boolean;
};

/** Result of an explicit request to restore the saved version. */
export type CollabRecoveryResult =
	| { ok: true }
	| { ok: false; message: string };

export type UseCollabDocResult = {
	/**
	 * The editing surface's whole contract; `null` only until the first connection
	 * attempt starts, and again once the document changes.
	 *
	 * It outlives a disconnect, deliberately. A reconnect is a rebuild underneath
	 * this object (see the header in `collab-session.ts`), so the buffer, the peers' carets and
	 * the editor's own view survive one. Nulling it here would unmount the editor
	 * and destroy the user's cursor and scroll position every time a laptop lid
	 * closed. Read `status` to decide whether editing is live; the surface makes
	 * the document read-only while it is not.
	 */
	session: OtEditSession | null;
	status: CollabDocStatus;
	/** The room has no place left for this tab. */
	full: boolean;
	/**
	 * The saved version is longer than a room can hold (`MAX_FILE_TEXT_LENGTH`), so no
	 * room is opened and `status` stays `"disconnected"`. The surface shows the
	 * saved version read-only and says why instead of retrying a refused seed.
	 */
	tooLarge: boolean;
	/** Restart an unavailable connection, preserving the session and its visible text. */
	retry: () => void;
	/** Verified principals, collapsed across tabs/processes; excludes this client. */
	participants: CollabParticipant[];
	/** Unique verified principals — includes the local client while connected. */
	peers: number;
	/** Local editing is blocked and the user must act. Mirrors `session.blocked()`. */
	blocked: OtBlockedState | null;
	/** Unacknowledged local edits are stuck behind a failing submission. */
	unsynced: boolean;
	/**
	 * This client holds edits the server has not agreed to yet, so `commitBasis()` is `null` and a
	 * commit taken right now could not be grounded. The surface must disable commit on this.
	 *
	 * Transient and self-clearing: every acknowledgement sets it false, and everything typed since
	 * the last one rides one composed submission, so the wait is a single round trip however fast
	 * the user types. Say so on the surface rather than presenting a dead button.
	 */
	unacknowledged: boolean;
	/**
	 * How many times local edits were actually lost; the surface warns on any.
	 *
	 * Scoped to one document's session and reset with every other derived signal when that session
	 * is torn down, so a warning can never follow the user to a document that lost nothing. A
	 * reconnect that ate no keystrokes -- including one whose in-flight submission the server had
	 * already accepted -- does not increment it: see `CollabSession`'s `#lostLocalEdits`.
	 */
	discarded: number;
	/** Code snapshot retained when reconnect cannot prove all local edits were accepted. */
	recoverableFiles: Record<string, string> | null;
	/** Explicit acknowledgment after copying/comparing the retained code. */
	clearRecoverableFiles: () => void;
	/**
	 * Which canonical revision the room represents. `null` until the first
	 * handshake answers. A commit's compare-and-swap must be pinned to this, never
	 * to whatever the canonical store reports at commit time — see the header in `collab-session.ts`.
	 */
	canonical: CollabCanonicalStamp | null;
	/**
	 * The room holds edits that a newer canonical revision would replace, so it
	 * refused to adopt it. Only the user can resolve this, through
	 * `replaceWithCanonical`.
	 */
	recoveryRequired: boolean;
	/**
	 * The user's explicit, warned choice to replace the shared draft with the
	 * canonical revision. Lands as one ordinary server-authored change, so peers
	 * see it converge rather than being reset.
	 */
	replaceWithCanonical: () => Promise<CollabRecoveryResult>;
	/**
	 * What a commit would be written from, taken right now: the room's text and
	 * the stream position it sits at. Call it before starting a commit and pass
	 * the result to `groundCommit` once the revision exists.
	 *
	 * `null` when the room is not live, or when this client still holds
	 * unacknowledged edits (`unacknowledged`) — the displayed text is then not any
	 * position's content, so there is nothing the room could be grounded on.
	 *
	 * A commit without a basis is not legal, and calling it legal is what wedged
	 * the document. See the commit notes in `collab-session.ts`.
	 */
	commitBasis: () => CollabCommitBasis | null;
	/**
	 * A commit succeeded: `basis` became canonical revision `revision`. Re-ground
	 * the room on it. The server validates the basis against its own stream, so
	 * this cannot move the room onto a revision its content never equalled.
	 */
	groundCommit: (
		basis: CollabCommitBasis,
		revision: number,
		revisionId: string | null,
	) => void;
	/** Publish this client's selection to peers; `null` withdraws it. */
	setSelection: (selection: CollabSelection | null) => void;
};
