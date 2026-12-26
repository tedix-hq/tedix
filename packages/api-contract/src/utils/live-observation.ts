/**
 * The one evidence format of a live Check's pass or fail. Settlement records
 * no verdict without it, and the runner asks for it again in the same session,
 * so both read it here.
 */
export const LIVE_EVIDENCE_FORMAT =
	"Live <full serving SHA>; Action: <what you did>; Observed: <what happened>";

/** How much of a verdict's evidence is kept and judged. */
export const CHECK_EVIDENCE_LIMIT = 1800;

export function liveObservationSha(evidence: unknown) {
	if (typeof evidence !== "string") return;
	return evidence
		.trim()
		.slice(0, CHECK_EVIDENCE_LIMIT)
		.match(/^Live ([a-f0-9]{40}); Action: \S.+?; Observed: \S.+/s)?.[1];
}

/** A live Check's pass or fail that cannot be recorded as it is written. */
export function lacksLiveProof(result: {
	verdict?: unknown;
	evidence?: unknown;
	coversVersion?: unknown;
}) {
	return (
		(result.verdict === "pass" || result.verdict === "fail") &&
		(!liveObservationSha(result.evidence) || !result.coversVersion)
	);
}
