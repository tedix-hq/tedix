import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { Receipt } from "./lane-receipts";

/**
 * The date a deferred run said its Work cannot continue before, while that
 * date is ahead and not yet recorded as the Work's start date.
 */
export function laneNotBefore(row: Receipt): string | undefined {
	if (
		row.notBeforeRecorded ||
		row.phase !== "deferred" ||
		row.laneResult?.outcome !== "deferred"
	)
		return;
	const { notBefore } = row.laneResult;
	return notBefore && Date.parse(notBefore) > Date.now()
		? notBefore
		: undefined;
}

const NOT_BEFORE_TIME_RE =
	/(?:Recheck at|Waits for its start date,) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/;

export function notBeforeRetryAt(detail: string, fallback: number): number {
	const match = NOT_BEFORE_TIME_RE.exec(detail);
	const parsed = match?.[1] ? Date.parse(match[1]) : Number.NaN;
	return Number.isFinite(parsed) && parsed > Date.now() ? parsed : fallback;
}

export function isSharedDeferral(detail: unknown): boolean {
	return (
		typeof detail === "string" &&
		/^(?:Deferred|Waiting\.|Waiting after two deferrals\.)/.test(detail)
	);
}

export function savedAdmissionReasons(note: string | undefined): unknown[] {
	const prefix = "Error: Admission not ready:";
	if (!note?.startsWith(prefix)) return [];
	try {
		const parsed: unknown = JSON.parse(note.slice(prefix.length));
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

export function isNotBeforeDeferral(
	receipt: Pick<Receipt, "notBeforeDeferred" | "note"> | undefined,
): boolean {
	if (receipt?.notBeforeDeferred) return true;
	const reasons = savedAdmissionReasons(receipt?.note);
	return (
		reasons.length > 0 &&
		reasons.every((reason) => isRecord(reason) && reason.code === "not_before")
	);
}

export function missingExecutorCapability(
	reasons: unknown[],
): string | undefined {
	for (const reason of reasons)
		if (
			isRecord(reason) &&
			reason.code === "capability_blocked" &&
			typeof reason.detail === "string" &&
			reason.detail.startsWith("Executor lacks capability ")
		)
			return reason.detail;
}

export function admissionRetryAt(refusals: number) {
	return (
		Date.now() +
		Math.min(60 * 60_000, 10 * 60_000 * 2 ** Math.min(refusals - 1, 3))
	);
}

export function hasLandedUnverifiedResult(row: Receipt) {
	return (
		row.phase === "settled" &&
		(row.outcome === "landed_unverified" ||
			(row.outcome === "succeeded" &&
				row.laneResult?.outcome === "landed_unverified")) &&
		!!row.commits?.length
	);
}

/**
 * Readiness gates that only an owner or admin can reopen. An elapsed task
 * deadline or a lapsed purpose window never clears by waiting, so a runner
 * that keeps asking spends a refused admission on every wake.
 */
const OWNER_RENEWAL_GATES: Record<string, string> = {
	task_contract:
		"Its task deadline or delegation terms no longer allow a run. An owner or admin can renew it with: tedix work edit <id> --task-deadline 7d",
	purpose:
		"Its purpose window has lapsed. An owner or admin can renew it with: tedix work edit <id> --renew-purpose",
};
const OWNER_RENEWAL_NOTE = "Owner renewal needed";

export function ownerRenewalNote(
	gates:
		| Array<{ gate: string; evaluation: string; detail: string }>
		| undefined,
): string | undefined {
	const gate = gates?.find(
		(row) => row.evaluation === "failed" && row.gate in OWNER_RENEWAL_GATES,
	);
	return gate && `${OWNER_RENEWAL_NOTE} (${gate.gate}): ${gate.detail}`;
}

/**
 * Why a receipt's Work revision stays parked until a person changes the
 * Work, in one plain line. Undefined while the run is in flight and for a
 * wait that ends on its own, such as a timed admission retry.
 */
export function laneHoldReason(row: Receipt): string | undefined {
	if (hasLandedUnverifiedResult(row)) return;
	if (!["settled", "deferred", "failed"].includes(row.phase)) return;
	if (
		(row.phase === "settled" || row.held) &&
		row.outcome === "succeeded" &&
		row.completionPending === false &&
		row.completionError
	)
		return row.completionError.startsWith("The result did not declare")
			? "The agent's run succeeded without declaring the task done, so the task was not completed."
			: "The agent finished, but Tedix refused to complete the task.";
	if (!row.held) return;
	if (row.note?.startsWith("Stopped by "))
		return "Someone stopped this run, so no agent starts this version of the task again.";
	if (row.note?.startsWith("Admission held:"))
		return "An earlier run already recorded a result for this version of the task, so no agent starts it again.";
	const renewal = row.note?.match(/^Owner renewal needed \((\w+)\)/)?.[1];
	if (renewal && OWNER_RENEWAL_GATES[renewal])
		return OWNER_RENEWAL_GATES[renewal].replace("<id>", row.itemId.slice(0, 8));
}
