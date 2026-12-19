import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { verificationRequirementLines } from "./delegation-verification";
import { nonNullRecord } from "./runtime-shared";

/**
 * How long a dispatched isolate run may go without publishing its first ledger
 * event before the observer treats it as stranded.
 *
 * Ordering invariant: this MUST sit outside the child's own start watchdog
 * (`apps/tedi-runtime/src/workflow-start-watchdog.ts`, 60s), otherwise the
 * parent seals a child that the child is still repairing. The old 45s value
 * inverted that ordering, and — because it was the same constant as the
 * dispatch budget — measured the child's first row against a clock that starts
 * when the operator's request arrives.
 */
export const KERNEL_DELEGATE_FIRST_EVENT_TIMEOUT_MS = 90_000;

/**
 * A quiet dispatch is sealed only when a second look, this long after the
 * first, still finds no child event. One empty page is not proof: live rows
 * 63387b00 (31 Oct 2026) and 6d2934f1 (1 Nov) were sealed as "timed out before
 * the child runtime published events" at 90-180 s although the child had
 * written `run.started` seconds after dispatch and went on to run for twenty
 * minutes; the person never saw its real failure. The first sighting is
 * stamped on the row (`metadata.staleDispatchObservedAt`); the read path and
 * the two-minute deadline sweep both confirm it.
 */
export const KERNEL_DELEGATE_STALE_CONFIRM_MS = 60_000;

/** The first quiet sighting stamped on the row, or null before one. */
export function staleDispatchObservedAt(row: KernelRuntimeRun): string | null {
	const value = nonNullRecord(row.metadata)?.staleDispatchObservedAt;
	return typeof value === "string" && Number.isFinite(Date.parse(value))
		? value
		: null;
}

export function isStaleDispatchConfirmed(
	row: KernelRuntimeRun,
	now = Date.now(),
): boolean {
	const observedAt = staleDispatchObservedAt(row);
	return (
		observedAt !== null &&
		now - Date.parse(observedAt) >= KERNEL_DELEGATE_STALE_CONFIRM_MS
	);
}

// Workstation-dispatched runs get a wider no-events window than isolate ones:
// a workstation wake/restore routinely
// exceeds the isolate budget before the first ledger event lands.
export const KERNEL_WORKSTATION_DISPATCH_TIMEOUT_MS = 180_000;

export function isWorkstationDispatchedRunRow(row: KernelRuntimeRun): boolean {
	return (
		nonNullRecord(row.runtimeMetadata)?.dispatch === "workstation-dispatched"
	);
}

export function isStaleDelegationDispatchRow(row: KernelRuntimeRun): boolean {
	if (row.status !== "queued" && row.status !== "running") return false;
	if (!row.delegatedTediId || !row.childRunId) return false;
	const referenceAt = row.startedAt ?? row.updatedAt ?? row.createdAt;
	const referenceMs = Date.parse(referenceAt);
	if (!Number.isFinite(referenceMs)) return false;
	const timeoutMs = isWorkstationDispatchedRunRow(row)
		? KERNEL_WORKSTATION_DISPATCH_TIMEOUT_MS
		: KERNEL_DELEGATE_FIRST_EVENT_TIMEOUT_MS;
	return Date.now() - referenceMs >= timeoutMs;
}

// ── Work-Item auto-tracking for kernel DIRECT delegations ──────────────────
//
// The kernel_runtime_runs row is the live run record; the Work Item is the
// DURABLE, provider-neutral work asset that survives the run. For a direct
// (non-plan) delegation the plan-path createWorkItem in approvePlanAssignments
// never fires, so without this the direct delegation leaves no durable WorkSpec.
// Create the specification and its fenced attempt at dispatch; the reconcile
// loop is the authoritative attempt-settlement and evidence adapter.

/**
 * Dispatch content for a kernel DIRECT delegation (the non-plan analogue of
 * `homePlanAssignmentDispatchContent`). Home owns the linked Work Item below
 * the model; the child executes the request and returns evidence only.
 *
 * A message a person sent to a tedi they picked in the chat is not wrapped:
 * the tedi receives it as written. The conversation, the Home run and the
 * tracking Work Item travel in the dispatch metadata instead. Only a verify
 * command the caller passed explicitly is appended.
 */
export function directDelegationDispatchContent(input: {
	content: string;
	delegateToTediId: string;
	homeRunId: string;
	workItemId: string;
	/** Exact verify command the child must run and quote before it reports. */
	verifyCommand?: string | null;
	/** A signed-in person picked this tedi for this message. */
	pickedByPerson?: boolean;
}): string {
	const verifyCommand = input.verifyCommand?.trim() || null;
	if (input.pickedByPerson)
		return verifyCommand
			? [
					input.content,
					"",
					...verificationRequirementLines(verifyCommand),
				].join("\n")
			: input.content;
	return [
		"Home delegated this request directly to you.",
		"",
		`Request: ${input.content.trim()}`,
		`Work Item: ${input.workItemId}`,
		`Home run: ${input.homeRunId}`,
		"",
		"Home owns the linked Work Item lifecycle below the model. You may read",
		"Work projects and items through assigned MCP apps when the request names",
		"the relevant workspace or project and your scopes allow it. Only the native",
		"close_completed_work_item tool, when present, may close OTHER settled coding",
		"Work within the project's explicit closeout request after verifying origin/main.",
		"Do NOT create, start, heartbeat, settle or close this delegation's Work tracking. Home writes",
		"durable progress from runtime events,",
		"extracts proof from this child run, and performs the only terminal settlement.",
		"Execute the actual request immediately and end with a clear outcome:",
		"- Respect the original request's mutation limits exactly. If the request",
		"  is read-only or says no production mutations, do not call write tools.",
		"- succeeded — the requested work is complete. Include available result refs;",
		"  a local commit or artifact alone does not mean the request was fulfilled.",
		"- failed — state what failed and what remains undone.",
		"- needs_follow_up — name the owner and the next concrete action.",
		"- Start the final response with exactly `Outcome: succeeded`, `Outcome: failed`,",
		"  or `Outcome: needs_follow_up` so Home can reconcile the attempt outcome.",
		...(verifyCommand
			? ["", ...verificationRequirementLines(verifyCommand), ""]
			: []),
		"Return concise evidence to Home tied back to this request when complete;",
		"the platform will attach it to the Work Item after the run settles.",
	].join("\n");
}
