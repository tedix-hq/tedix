import { isHomeDelegationApprovalId } from "@tedix/api-contract/utils/home-delegation-approval";
import type { ApprovalCardData } from "./chat-approval-data";

export function hasOsApprovalAuthority(
	authority: { permissions: readonly string[] } | undefined,
): boolean {
	return authority?.permissions.includes("os:approve") ?? false;
}

export function isActionableRuntimeApproval(approval: {
	review: { decisionMode: string; timeout: { expired: boolean } };
}): boolean {
	return (
		approval.review.decisionMode === "approve_or_reject" &&
		!approval.review.timeout.expired
	);
}

export function approvalsForAuthority(
	cards: readonly ApprovalCardData[],
	authority:
		| { role?: string | null; permissions: readonly string[] }
		| undefined,
): ApprovalCardData[] {
	return cards.map((card) => {
		if (card.decisionMode === "no_action" || card.expired) return card;
		const delegation = isHomeDelegationApprovalId(card.approvalId);
		const canDecide = delegation
			? authority?.permissions.includes("tedis:update") &&
				(authority.role === "owner" || authority.role === "admin")
			: hasOsApprovalAuthority(authority);
		return canDecide
			? card
			: {
					...card,
					decisionMode: "no_action",
					sessionScopeKey: undefined,
					noActionNote: delegation
						? "An organization owner or admin must decide this delegation. Your account cannot approve or reject it."
						: "Your account cannot decide this approval. Ask an authorized operator to review it.",
				};
	});
}
