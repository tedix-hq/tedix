import type {
	OfficeActivityRow,
	OfficeCanonicalRow,
} from "@tedix/api-contract/schemas/office-activity";
import { normalizeD1Timestamp, formatDateTime } from "@/lib/time";

const REASONS = {
	reported: "Status hook observed; Work completion is separate",
	working: "Deferred to the running session's hooks",
	session_unavailable: "Session unavailable or still open; left undelivered",
	host_mismatch: "Originating host does not match",
	receipt_unconfirmed:
		"Previous delivery is unconfirmed; retained for inspection",
	delivery_failed: "Delivery failed",
	delivery_confirmed: "Exact-session delivery confirmed",
	queue_unconfirmed: "Queued or unconfirmed; pickup is unknown",
	resume_running: "A resume is still running",
} as const;

function canonicalOfficeLine(row: OfficeCanonicalRow): {
	title: string;
	outcome: string;
} {
	switch (row.stage) {
		case "saved":
			return {
				title: "Reply saved; delivery is unconfirmed",
				outcome: "unknown",
			};
		case "queued":
			return {
				title: "Reply queued/unconfirmed; awaiting session acknowledgement",
				outcome: "unknown",
			};
		case "delivered":
			return {
				title: "Reply delivered to the originating session",
				outcome: "success",
			};
		case "acknowledged":
			return {
				title: "Reply acknowledged by the originating session",
				outcome: "success",
			};
		case "handed_off":
			return {
				title: "Reply handed off; originating session delivery is unconfirmed",
				outcome: "deferred",
			};
		case "work_closed":
			return {
				title: row.resultRecorded
					? "Work closed after a successful run with a result note"
					: "Work closed. Review the records supporting the result.",
				outcome: "observed",
			};
		case "attempt_succeeded":
			return {
				title: row.resultRecorded
					? "Run succeeded and recorded a result note"
					: "Run succeeded. The result is unknown.",
				outcome: row.resultRecorded ? "success" : "unknown",
			};
		case "attempt_failed":
			return { title: "Run failed", outcome: "failed" };
		case "attempt_cancelled":
			return {
				title: "Run cancelled before it recorded a result",
				outcome: "observed",
			};
		case "attempt_expired":
			return {
				title: "Run expired before it recorded a result",
				outcome: "failed",
			};
		case "unknown":
			return row.source === "reply"
				? {
						title: "How the reply was delivered is unknown",
						outcome: "unknown",
					}
				: {
						title: "Run ended. Its outcome is unknown.",
						outcome: "unknown",
					};
	}
}

const STATES = {
	working: "working",
	needs_you: "Needs you",
	done: "done",
	error: "an error",
	ended: "ended",
} as const;

function hookLine(row: OfficeActivityRow) {
	if (
		row.host === "opencode" &&
		row.trigger === "PermissionRequest" &&
		row.reportedState === "working"
	)
		return "PermissionRequest · OpenCode requested permission. The agent approves these requests automatically.";
	return `${row.trigger === "reply_drain" ? "Reply fallback" : row.trigger} · ${REASONS[row.reason]}${row.reportedState ? ` · Session reported ${STATES[row.reportedState]}` : ""}`;
}

function hookEvidence(row: OfficeActivityRow) {
	const combined =
		row.occurrences > 1
			? ` · ${row.occurrences} matching reports combined${row.firstAt ? ` since ${formatDateTime(new Date(row.firstAt))}` : ""}`
			: "";
	return `Reported by CLI ${row.reporterVersion}${combined}`;
}

export function officeTimelineRows(
	operations: OfficeActivityRow[],
	canonical: OfficeCanonicalRow[],
) {
	return [
		...operations.map((row) => ({
			...row,
			title: hookLine(row),
			attemptId: null,
			evidence: hookEvidence(row),
		})),
		...canonical.map((row) => ({
			...row,
			...canonicalOfficeLine(row),
			evidence:
				row.source === "work"
					? "The Work history records this event. Check tests, publication, release and live results separately."
					: "Canonical reply receipt",
		})),
	].sort(
		(a, b) =>
			Date.parse(normalizeD1Timestamp(b.at)) -
				Date.parse(normalizeD1Timestamp(a.at)) || b.id.localeCompare(a.id),
	);
}
