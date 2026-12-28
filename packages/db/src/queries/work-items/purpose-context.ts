import { and, eq, gt, inArray, isNotNull, or } from "drizzle-orm";
import type { WorkItemClass } from "../../schema/work-item-enums";
import { workItems } from "../../schema-pg/tables/work";
import type { WorkItem } from "../../schema/work-items";

/** Maximum lifetime of a non-objective operational exception. */
export const WORK_ITEM_PURPOSE_EXCEPTION_MAX_MS = 30 * 24 * 60 * 60 * 1000;

/** Default lifetime of a non-objective operational exception. */
export const DEFAULT_PURPOSE_EXCEPTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Canonical purpose-context defaults for internal work-item creators. Returns
 * the exact fields a creator spreads into `createWorkItem`: the objective link
 * when one exists, otherwise the caller's operational class with a bounded
 * exception expiry (default 7 days from `now`).
 *
 * Surfaces that do not import `@tedix/db` (e.g. `apps/tedi-runtime/src/brain`)
 * mirror this policy locally with a comment pointing here.
 */
export function workItemPurposeFor(input: {
	objectiveId?: string | null;
	workClass: WorkItemClass;
	ttlMs?: number;
	now?: Date;
}):
	| { objectiveId: string }
	| { workClass: WorkItemClass; purposeExceptionExpiresAt: string } {
	if (input.objectiveId) return { objectiveId: input.objectiveId };
	const nowMs = (input.now ?? new Date()).getTime();
	return {
		workClass: input.workClass,
		purposeExceptionExpiresAt: new Date(
			nowMs + (input.ttlMs ?? DEFAULT_PURPOSE_EXCEPTION_TTL_MS),
		).toISOString(),
	};
}

/**
 * Admission boundary for purpose context. Objective work needs its objective
 * intact, and an operational exception stops being eligible when it expires.
 *
 * Undeclared purpose (`work_class IS NULL`) is NOT admissible. Nullable
 * `work_class` was a read-side migration grace period so the pre-contract board
 * stayed operable; it was never authority to schedule work nobody declared a
 * reason for. Because this predicate's only consumer is the ready-queue
 * candidate filter, that grace period silently made a closed cohort of legacy
 * rows (none created since purpose enforcement shipped) compete for admission ahead of declared work. Those rows
 * stay readable, cancellable, and completable — they simply stop being
 * scheduled.
 */
export function activePurposeContext(at: string) {
	return or(
		and(eq(workItems.workClass, "objective"), isNotNull(workItems.objectiveId)),
		and(
			inArray(workItems.workClass, ["maintenance", "incident", "hygiene"]),
			gt(workItems.purposeExceptionExpiresAt, at),
		),
	)!;
}

export function hasActivePurposeContext(
	item: Pick<
		WorkItem,
		"workClass" | "objectiveId" | "purposeExceptionExpiresAt"
	>,
	at: string,
	ownerDelegated = false,
): boolean {
	if (ownerDelegated) return true;
	// Undeclared purpose is not an active purpose context. See
	// `activePurposeContext` for why the legacy null grace period ended.
	if (item.workClass === null) return false;
	if (item.workClass === "objective") return item.objectiveId !== null;
	return Boolean(
		item.purposeExceptionExpiresAt && item.purposeExceptionExpiresAt > at,
	);
}
/**
 * The parent whose operational window bounds a child's renewal. A completed or
 * cancelled parent no longer runs, and its lapsed window must not strand the
 * child it left behind: only the owner's own bounds then apply.
 */
export function purposeBoundingParent<T extends Pick<WorkItem, "disposition">>(
	parent: T | null | undefined,
): T | null {
	return parent &&
		parent.disposition !== "completed" &&
		parent.disposition !== "cancelled"
		? parent
		: null;
}

/**
 * The operational purpose window an acceptance leaves behind. Acceptance is a
 * fresh owner decision that the work is wanted now, so it re-asserts the
 * default window from the acceptance instant. Without this, work filed into a
 * project more than seven days before it was accepted came out of `accept`
 * already `purpose_blocked`, and only an owner/admin specification edit could
 * free it. The window never shortens, never outlives an operational parent's,
 * and objective or undeclared purpose is left alone. Returns null when nothing
 * changes.
 */
export function acceptanceRenewedPurposeExpiry(
	item: Pick<WorkItem, "workClass" | "purposeExceptionExpiresAt">,
	parent: Pick<WorkItem, "workClass" | "purposeExceptionExpiresAt"> | null,
	acceptedAt: string,
): string | null {
	if (
		item.workClass !== "maintenance" &&
		item.workClass !== "incident" &&
		item.workClass !== "hygiene"
	)
		return null;
	const acceptedMs = Date.parse(acceptedAt);
	if (!Number.isFinite(acceptedMs)) return null;
	let renewedMs = acceptedMs + DEFAULT_PURPOSE_EXCEPTION_TTL_MS;
	const parentExpiry =
		parent?.workClass && parent.workClass !== "objective"
			? parent.purposeExceptionExpiresAt
			: null;
	if (parentExpiry) {
		const parentMs = Date.parse(parentExpiry);
		if (Number.isFinite(parentMs)) renewedMs = Math.min(renewedMs, parentMs);
	}
	const currentMs = item.purposeExceptionExpiresAt
		? Date.parse(item.purposeExceptionExpiresAt)
		: Number.NaN;
	if (renewedMs <= acceptedMs) return null;
	if (Number.isFinite(currentMs) && currentMs >= renewedMs) return null;
	return new Date(renewedMs).toISOString();
}
