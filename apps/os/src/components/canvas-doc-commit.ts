import { sameDraftText } from "@/collab/ot/draft-equivalence";
import { parseDraft } from "@/lib/canvas-draft";
import type { CollabDocCanonical } from "@/lib/collab-doc-types";
import { canonicalJsonText } from "@/lib/diff/canonical-json";

/**
 * Why Commit is waiting while this client's latest keystrokes are unacknowledged.
 *
 * Phrased as a transient, self-clearing state rather than a refusal, because that is what it is:
 * the room is saving, and one round trip later Commit is live again. See `commitDisabled`.
 *
 * And it does not promise the room will GET them, because it cannot. There is no offline log (see
 * `@/lib/collab-session`): if the socket dies before the acknowledgement, the client goes with it
 * and these exact edits are gone. The earlier wording — "as soon as the room has them" — asserted
 * an outcome the transport does not guarantee, and the reconnect that discarded them raised the
 * warning below to say the opposite. Name the condition instead, so the two surfaces agree.
 */
export const UNACKNOWLEDGED_COMMIT_MESSAGE =
	"Sending your latest edits… Save will be available when they arrive. If the connection drops first, they are discarded.";

/**
 * View state (a deck's `activeSlideId`) is not an unsaved change; the room
 * applies the same rule when it decides whether a newer version may load.
 */
export function draftMatchesSavedText(
	docText: string,
	canonicalDoc: CollabDocCanonical | null,
): boolean {
	const draftParsed = parseDraft(docText);
	const savedParsed = canonicalDoc ? parseDraft(canonicalDoc.text) : null;
	return Boolean(
		canonicalDoc &&
		draftParsed.ok &&
		savedParsed?.ok &&
		(canonicalJsonText(draftParsed.value) ===
			canonicalJsonText(savedParsed.value) ||
			sameDraftText(canonicalDoc.text, docText)),
	);
}

export function documentSaveStatusLabel(state: {
	detailError: boolean;
	tooLarge: boolean;
	live: boolean;
	status: string;
	recoveryRequired: boolean;
	canonicalRevision: number | null;
	committing: boolean;
	syncing: boolean;
	draftMatchesSaved: boolean;
	committedRevision: number | null;
}): string {
	if (state.detailError) return "Unavailable";
	if (state.tooLarge) return "Read-only";
	if (!state.live)
		return state.status === "connecting"
			? "Connecting…"
			: "Disconnected · Changes paused";
	if (state.recoveryRequired && state.canonicalRevision !== null)
		return `Newer version saved (v${state.canonicalRevision})`;
	if (state.committing) return "Saving version…";
	if (state.syncing) return "Syncing changes…";
	if (!state.draftMatchesSaved) return "Not saved yet";
	return state.committedRevision !== null
		? `Saved version ${state.committedRevision}`
		: "Saved";
}
