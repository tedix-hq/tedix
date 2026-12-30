import { PageShell } from "@/components/kumo/page-shell";
import { NeedsYouCard } from "@/components/needs-you-card";
import {
	InboxAccessRequests,
	UnreadNotices,
} from "@/components/unread-notices";

/** Everything new for the person, in one place: `/inbox`. */
export function UnreadPage() {
	return (
		<PageShell title="Inbox" data-layout="list">
			<InboxAccessRequests />
			<NeedsYouCard
				limit={10}
				inlineHandIns
				inlineRuleApprovals
				beforeProposals={<UnreadNotices />}
			/>
		</PageShell>
	);
}
