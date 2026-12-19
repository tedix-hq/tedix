import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BaseContext } from "../../orpc";
import { readChildRunEvidenceRows } from "./child-run-evidence-rows";
import { summarizeChildRuntimeEvents } from "./child-run-events";

/**
 * Read and summarize the child runtime events for a single delegation child run.
 * Returns the `summarizeChildRuntimeEvents` summary (which includes
 * `childRunStatus`, `childRunPreview`, etc.) or null when no events exist or the
 * read fails. Mutation-owning callers use readSingleChildRunObservation to
 * distinguish unavailable evidence from a confirmed empty ledger.
 */
export async function readSingleChildRunSummary(
	context: BaseContext,
	ref: { organizationId?: string; tediId: string; runId: string },
): Promise<Record<string, unknown> | null> {
	return (await readSingleChildRunObservation(context, ref)).summary;
}

/** Availability and summary from the same bounded child ledger read. */
export async function readSingleChildRunObservation(
	context: BaseContext,
	ref: { organizationId?: string; tediId: string; runId: string },
): Promise<{
	summary: Record<string, unknown> | null;
	readAvailable: boolean;
}> {
	try {
		const { eventRows, eventReadAvailable } = await readChildRunEvidenceRows(
			context,
			{
				artifactLimit: 0,
				eventLimit: 25,
				// Include the mapped workstation run. A workstation child's
				// `...:workstation:...` run-id carries no events itself — they live under
				// the mapped run-id (chatDispatchIdempotency). Without this the
				// crash-lease self-heal is blind to workstation delegations (the exact
				// firecrawl/750ee463 cohort) and falls through to crash-fail. Mirrors
				// the on-read reconciler (readChildRunStatusesForRunRows, which passes
				// the run's workstationDispatch flag) so the sweep recovers BOTH paths.
				includeMappedWorkstationRun: true,
				organizationId: ref.organizationId,
				runId: ref.runId,
				tediId: ref.tediId,
			},
		);
		return {
			summary: eventReadAvailable
				? summarizeChildRuntimeEvents(eventRows)
				: null,
			readAvailable: eventReadAvailable,
		};
	} catch (error) {
		console.warn("[kernelRuntime] readSingleChildRunSummary failed", {
			exception: safeExceptionTopology(error),
			runId: ref.runId,
			tediId: ref.tediId,
		});
		return { summary: null, readAvailable: false };
	}
}
