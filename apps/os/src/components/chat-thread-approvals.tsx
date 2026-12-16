import { ApprovalInputGate } from "@/components/chat-message-parts";
import type { useChatApprovals } from "./use-chat-approvals";

export function ChatThreadApprovals({
	approvals,
}: {
	approvals: ReturnType<typeof useChatApprovals>;
}) {
	const { blockingApprovalCards, approvalCardInView, showApprovalCard } =
		approvals;
	return blockingApprovalCards.length > 0 && !approvalCardInView ? (
		<ApprovalInputGate
			count={blockingApprovalCards.length}
			onShow={showApprovalCard}
		/>
	) : null;
}
