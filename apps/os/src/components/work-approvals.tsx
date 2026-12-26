import { useEffect, useState } from "react";
import { ActivityAutoApproval } from "@/components/activity-auto-approval";
import { ActivityHistory } from "@/components/activity-history";
import { useApprovalInbox } from "@/components/approval-inbox";
import type { ApprovalFilter } from "@/components/approval-inbox-filters";
import { ApprovalProvenanceHistory } from "@/components/approval-provenance";
import { Text } from "@/components/kumo/text";
import { useOsFormattingPreferences } from "@/lib/format";
import { usePushConversation } from "@/lib/use-push-conversation";
import type { ApprovalsView } from "@/lib/work-home-search";
import { NeedsYou } from "./work-approvals-needs-you";
import { WorkStartHistory } from "./work-start-approval-history";

export function WorkApprovalsPage({
	focusProposalId,
	focusApprovalId,
	onFocusResolved,
	filter,
	onFilterChange,
	view = "waiting",
	focusedOnly = false,
}: {
	focusProposalId?: string;
	focusApprovalId?: string;
	onFocusResolved?: () => void;
	/** Show only the opened approval, without the list around it. */
	focusedOnly?: boolean;
	/** Which part shows; the Work toolbar picks it and the URL keeps it. */
	view?: ApprovalsView;
	/** The tedi and tool the list is narrowed to (carried in the URL). */
	filter?: ApprovalFilter;
	onFilterChange?: (filter: ApprovalFilter) => void;
} = {}) {
	const [localFilter, setLocalFilter] = useState<ApprovalFilter>({});
	const activeFilter = filter ?? localFilter;
	const changeFilter = onFilterChange ?? setLocalFilter;
	useOsFormattingPreferences();
	const visibilityKey = focusProposalId
		? `work-approval:${focusProposalId}`
		: focusApprovalId
			? `work-approval:${focusApprovalId}`
			: null;
	const visibilityRef = usePushConversation<HTMLDivElement>(visibilityKey);
	const inbox = useApprovalInbox({ focusApprovalId, showExpired: true });
	const { workStartPending } = inbox;
	// Only dismiss the link we just decided, even if navigation happened during the save.
	const resolvedFocus = Boolean(
		focusApprovalId && inbox.outcome?.approvalId === focusApprovalId,
	);
	useEffect(() => {
		if (resolvedFocus) onFocusResolved?.();
	}, [resolvedFocus, onFocusResolved]);
	return (
		<div ref={visibilityRef} className="grid min-w-0 gap-4">
			{view === "auto" ? (
				<div className="pt-2 pb-28 md:pb-16">
					<Text as="p" className="m-0 pb-1" role="body" tone="secondary">
						Choose what can run without asking each time. Existing permissions
						and safeguards still apply.
					</Text>
					<ActivityAutoApproval canChange={inbox.canDecide} />
				</div>
			) : view === "history" ? (
				<div className="pt-2 pb-28 md:pb-16">
					<ActivityHistory
						canRetry={inbox.canDecide}
						tediNames={inbox.tediNames}
					/>
					<div className="px-4 py-3">
						<ApprovalProvenanceHistory />
					</div>
					<WorkStartHistory />
				</div>
			) : (
				<NeedsYou
					inbox={inbox}
					workStartPending={workStartPending}
					focusProposalId={focusProposalId}
					focusApprovalId={resolvedFocus ? undefined : focusApprovalId}
					focusedOnly={focusedOnly}
					filter={activeFilter}
					onFilterChange={changeFilter}
				/>
			)}
		</div>
	);
}
