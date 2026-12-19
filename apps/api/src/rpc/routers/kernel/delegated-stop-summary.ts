import { hasDelegatedOutput, stripSyntheticMarkers } from "./delegated-output";
import {
	classifyDelegatedStop,
	type DelegatedStopClassification,
} from "./delegated-stop";
import {
	BLOCKED_STOP_REASON,
	delegationBlockerFromRecord,
} from "./delegation-blocker";

/**
 * Recover the stop classification from a child-run summary or a persisted
 * run-metadata record (`childRunStatus` / `childRunStopReason` /
 * `childRunStopDetail` / `childRunPreview`). Older rows persisted `partial`
 * for a marker-only stop; re-reading the preview corrects them on read.
 */
export function delegatedStopFromSummary(
	summary: Record<string, unknown> | null | undefined,
): DelegatedStopClassification | null {
	if (!summary) return null;
	const status = summary.childRunStatus;
	const stopReason =
		typeof summary.childRunStopReason === "string"
			? summary.childRunStopReason
			: null;
	const preview =
		typeof summary.childRunPreview === "string"
			? summary.childRunPreview
			: null;
	if (status !== "partial" && !stopReason) return null;
	const classified = classifyDelegatedStop({
		assistantText: preview,
		structuredStopReason: stopReason,
	});
	const persistedDetail =
		typeof summary.childRunStopDetail === "string"
			? summary.childRunStopDetail
			: null;
	const persistedBlocker = delegationBlockerFromRecord(summary.childRunBlocker);
	if (classified) {
		return {
			...classified,
			...(persistedDetail ? { detail: persistedDetail } : {}),
			...(persistedBlocker && !classified.blocker
				? {
						blocker: persistedBlocker,
						stopReason: BLOCKED_STOP_REASON,
						outcome: "failed" as const,
					}
				: {}),
		};
	}
	// A persisted blocker whose preview was clamped past the declaring line
	// still reaches Home as data.
	if (persistedBlocker || stopReason === BLOCKED_STOP_REASON) {
		return {
			outcome: "failed",
			stopReason: BLOCKED_STOP_REASON,
			detail:
				persistedDetail ??
				persistedBlocker?.detail ??
				"The tedi could not proceed",
			steps: null,
			output: preview ? stripSyntheticMarkers(preview) : "",
			blocker: persistedBlocker,
		};
	}
	// A persisted `partial` whose preview never carried a marker (a reported
	// partial clamped out of the preview, or no preview at all) keeps its label
	// unless the preview is present and empty of anything but markers.
	return {
		outcome:
			preview !== null && !hasDelegatedOutput(preview) ? "failed" : "partial",
		stopReason: stopReason ?? "reported_partial",
		detail: persistedDetail ?? "The tedi reported a partial result",
		steps: null,
		output: preview ? stripSyntheticMarkers(preview) : "",
	};
}
