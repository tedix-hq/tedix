/**
 * Which finished turns may be learned from. A request the person refused, or
 * never answered, is not a wish to remember: it could steer later answers in a
 * direction they turned down.
 */
import type { WorkspaceStorage } from "./runtime";

/** The reply of a turn that is learned once its open cards are approved. */
export const learnAfterApprovalKey = (turnId: string) =>
	`learn-after-approval:${turnId}`;

/** A turn Tedix started to report decisions. The person did not write it. */
export const decisionNoteKey = (turnId: string) => `decision-note:${turnId}`;

/** How the approval cards of one turn stand. */
export function turnApprovals(
	store: Pick<WorkspaceStorage, "exec">,
	turnId: string,
): "refused" | "waiting" | "clear" {
	const statuses = store
		.exec<{ status: string }>(
			"SELECT DISTINCT status FROM approvals WHERE turn_id = ?",
			turnId,
		)
		.map(({ status }) => status);
	if (statuses.includes("denied") || statuses.includes("expired"))
		return "refused";
	return statuses.includes("pending") ? "waiting" : "clear";
}
