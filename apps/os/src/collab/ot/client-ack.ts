// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.
import type { CodeChange } from "./code-change";
import type {
	CodeChangeRow,
	CodeChangeSubmission,
	StreamPosition,
} from "./wire";

export interface InflightSubmission {
	/** The payload as first sent. Retries must keep it byte-identical for authority dedupe. */
	readonly wire: CodeChangeSubmission;
	/** The same change rebased over remote rows since submission, as used in the display. */
	change: CodeChange;
	/** Where the authority says it landed, used as a backstop if the echo is lost. */
	accepted?: StreamPosition;
}

/** Does this broadcast row echo the submission from this client session? */
export function isSubmissionEcho(
	row: CodeChangeRow,
	inflight: InflightSubmission | null,
): boolean {
	return (
		row.submission !== undefined &&
		inflight !== null &&
		row.submission.clientId === inflight.wire.clientId &&
		row.submission.seq === inflight.wire.seq
	);
}

/**
 * A reply can fill a missing echo only when it names the very next revision. By then the
 * client's change has been rebased over the same preceding rows as the authority's copy.
 */
export function getNextInflightAck(
	position: StreamPosition,
	inflight: InflightSubmission,
): StreamPosition | undefined {
	const accepted = inflight.accepted;
	if (
		accepted?.generation === position.generation &&
		accepted.revision === position.revision + 1
	) {
		return accepted;
	}
	return undefined;
}
