import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { toJsonRecord } from "@tedix/db/utils/json";
import type { BaseContext } from "../../orpc";
import { readSingleChildRunSummary } from "./child-run-summary";
import {
	childRunStatusFromSummary,
	errorMessage,
	isTerminalChildRunStatus,
	nonNullRecord,
	nowIso,
} from "./runtime-shared";

// Cancel can race auto-dispatch: the child link can land after cancel core
// looked for it. Delegation runners register the same stop mechanism used by
// cancel core so reconciliation can use it without importing the runners.
type CanceledParentChildStopResult = {
	attempted: boolean;
	outcome: "succeeded" | "failed" | "skipped";
	error?: string;
};

type CanceledParentChildStopper = (
	context: BaseContext,
	input: {
		organizationId: string;
		delegatedTediId: string;
		childRunId: string;
		childConversationId: string | null;
		reason?: string;
	},
) => Promise<CanceledParentChildStopResult>;

let canceledParentChildStopper: CanceledParentChildStopper | null = null;

export function registerCanceledParentChildStopper(
	stopper: CanceledParentChildStopper | null,
): void {
	canceledParentChildStopper = stopper;
}

/**
 * Terminal parents are excluded from the batch child-status read. Read a
 * single summary here unless cancel core already stopped the child or a
 * prior reconciliation recorded its decision. Stop and marker-write failures
 * are fail-soft. Return the row with the marker, or null if no action was taken.
 */
export async function stopCanceledParentChildIfLive(
	context: BaseContext,
	row: KernelRuntimeRun,
): Promise<KernelRuntimeRun | null> {
	if (!canceledParentChildStopper) return null;
	if (!row.delegatedTediId || !row.childRunId) return null;
	const metadata = nonNullRecord(row.metadata) ?? {};
	const coreStop = nonNullRecord(metadata.delegatedChildStop);
	if (coreStop?.outcome === "succeeded") return null;
	if (nonNullRecord(metadata.canceledChildStopReconcile)) return null;
	const summary = await readSingleChildRunSummary(context, {
		organizationId: row.organizationId,
		tediId: row.delegatedTediId,
		runId: row.childRunId,
	});
	const childStatus = summary ? childRunStatusFromSummary(summary) : null;
	const at = nowIso();
	let marker: Record<string, unknown>;
	if (isTerminalChildRunStatus(childStatus)) {
		// Remember the decision so later reads skip both the lookup and the stop.
		marker = {
			attempted: false,
			outcome: "skipped",
			childRunId: row.childRunId,
			childRunStatus: childStatus,
			at,
		};
	} else {
		let stop: CanceledParentChildStopResult;
		try {
			stop = await canceledParentChildStopper(context, {
				organizationId: row.organizationId,
				delegatedTediId: row.delegatedTediId,
				childRunId: row.childRunId,
				childConversationId: row.childConversationId ?? null,
				reason: "Parent Home run canceled by operator",
			});
		} catch (error) {
			stop = { attempted: true, outcome: "failed", error: errorMessage(error) };
		}
		marker = {
			attempted: stop.attempted,
			outcome: stop.outcome,
			...(stop.error ? { error: stop.error.slice(0, 200) } : {}),
			childRunId: row.childRunId,
			at,
		};
	}
	const nextMetadata = { ...metadata, canceledChildStopReconcile: marker };
	try {
		await updateKernelRuntimeRunForOrg(context.db, {
			id: row.id,
			organizationId: row.organizationId,
			patch: { metadata: toJsonRecord(nextMetadata) },
		});
	} catch (error) {
		console.warn(
			"[kernelRuntime] canceled-child stop marker persist failed",
			errorMessage(error),
		);
		// An undurable marker leaves the idempotent stop eligible for retry.
	}
	return { ...row, metadata: toJsonRecord(nextMetadata) };
}
