import type {
	LearningImprovementProposal,
	LearningImprovementStatus,
} from "@tedix/api-contract/schemas/learning-feedback";
import type { BadgeVariant } from "@/components/kumo/badge";

export const PROPOSAL_STATUS: Record<
	LearningImprovementStatus,
	{ label: string; variant: BadgeVariant }
> = {
	proposed: { label: "Proposed", variant: "outline" },
	evaluating: { label: "Being measured", variant: "info" },
	ready_for_review: { label: "Ready for review", variant: "warning" },
	approved_for_handoff: { label: "Approved", variant: "success" },
	rejected: { label: "Rejected", variant: "secondary" },
};

/** Roles the API lets review a proposal (`tedis:update` is admin-tier). */
export function canReviewImprovements(role: string | null | undefined) {
	return role === "owner" || role === "admin";
}

/**
 * What measurement says about a proposal so far. The API moves a proposal to
 * `ready_for_review` only when the pinned follow-up shows the issue recurring
 * less often than the baseline (and approval needs that state), so a measured
 * proposal still `evaluating` did not help yet. A rejection can happen at any
 * measured state, so its status alone says nothing about the result.
 */
export function proposalOutcome(
	proposal: Pick<
		LearningImprovementProposal,
		"status" | "baselineMeasurementId" | "followupMeasurementId"
	>,
): "unmeasured" | "helped" | "not_yet" | "measured" {
	if (!proposal.baselineMeasurementId || !proposal.followupMeasurementId) {
		return "unmeasured";
	}
	switch (proposal.status) {
		case "ready_for_review":
		case "approved_for_handoff":
			return "helped";
		case "evaluating":
			return "not_yet";
		default:
			return "measured";
	}
}
