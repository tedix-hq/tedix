import type { DelegationResolutionAction } from "@tedix/api-contract/utils/delegation-resolution-claim";

export type ApprovalCardData = {
	/** approvalRequestId — the identity handed back to onResolve. */
	approvalId: string;
	/** The PARENT Home run to respond on (`kernelRuntime.respondApproval`). */
	runId: string;
	summary: string;
	/** operatorQuestion / args preview — the secondary explanatory line. */
	detail?: string | null;
	/** Tool arguments stay behind the details disclosure. */
	detailDisclosure?: boolean;
	/** The proposed call's full arguments, shown as formatted JSON. */
	args?: unknown;
	/** The proposed tool and app, shown quietly under the details. */
	toolName?: string | null;
	appSlug?: string | null;
	/** The proposed write's classified risk ("low", "medium", "high"). */
	riskTier?: string | null;
	/** The raw policy code behind `detail`, shown only in a tooltip. */
	reasonCode?: string | null;
	tediName?: string | null;
	/** The tedi the request acts for or delegates to, when known. */
	tediId?: string | null;
	/** First words of the operator's delegated request (untrusted text). */
	requestPreview?: string | null;
	status: "pending" | "escalated";
	/** Defaults to "approve_or_reject"; "no_action" renders without buttons. */
	decisionMode?: "approve_or_reject" | "no_action";
	/** Replaces the generic "no_action" explanation when a card knows why. */
	noActionNote?: string;
	/** Expired approvals are denied by default and render without buttons. */
	expired?: boolean;
	requestedAt?: string | null;
	/** End of the review window; the request expires unanswered after it. */
	expiresAt?: string | null;
	/** In-memory-only CLI-compatible scope for "always allow this session". */
	sessionScopeKey?: string;
	/**
	 * A decision on this delegation is being recorded, or was recorded by a
	 * resolver that was cut off. Absent means Approve and Reject both work.
	 */
	resolution?: Exclude<DelegationResolutionAction, { kind: "decide" }>;
};

/** The person's one available action while a decision is pending or unfinished. */
export function resolutionNote(
	resolution: NonNullable<ApprovalCardData["resolution"]>,
): string {
	return resolution.kind === "recording"
		? "Being recorded… A decision on this request is being saved. Check again in a moment."
		: `Your earlier ${resolution.decision === "approve" ? "approval" : "rejection"} was recorded but did not finish. ${resolution.decision === "approve" ? "Approve" : "Reject"} again to finish it.`;
}
