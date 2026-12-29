import { PageShell } from "@/components/kumo/page-shell";
import { useQuery } from "@tanstack/react-query";
import { workItemsAwaitingMyApprovalQueryOptions } from "@/lib/query-options/work";
import { HandedInCards } from "./work-hand-in-approval-cards";
import { NeedsYouCard } from "@/components/needs-you-card";
import { UnreadNotices } from "@/components/unread-notices";

/** Everything new for the person, in one place: `/inbox`. */
export function UnreadPage() {
	const handIns = useQuery(workItemsAwaitingMyApprovalQueryOptions());
	return (
		<PageShell title="Inbox" data-layout="list">
			<NeedsYouCard limit={10} />
			{handIns.data?.data.length ? (
				<HandedInCards rows={handIns.data.data} />
			) : null}
			<UnreadNotices />
		</PageShell>
	);
}
