// Reasons where asking again can help. Any other reason the server gives means
// the related records are not there to read yet, so Retry would do nothing.
const FAILURE_REASONS = new Set(["neo4j_unreachable", "graph_query_failed"]);

/** The one line to show instead of related decisions, or null to carry on. */
export function relatedRecordsNote(
	meta: { degraded?: boolean; projectionReason?: string | null } | undefined,
): string | null {
	const reason = meta?.degraded ? meta.projectionReason : null;
	if (!reason || FAILURE_REASONS.has(reason)) return null;
	return reason === "graph_view_turned_off"
		? "Related decisions are turned off here."
		: "Related decisions appear here once Tedix has linked them.";
}
