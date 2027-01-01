import { PageShell } from "@/components/kumo/page-shell";
import {
	INBOX_NEEDS_YOU,
	INBOX_UNREAD,
	InboxJump,
} from "@/components/inbox-jump";
import { NeedsYouCard } from "@/components/needs-you-card";
import { HandedInCards } from "@/components/work-hand-in-approval-cards";
import { useOsLocale } from "@/lib/use-os-locale";
import { germanCopy } from "@/shared/os-copy-de";
import {
	InboxAccessRequests,
	UnreadNotices,
} from "@/components/unread-notices";

/** Everything new for the person, in one place: `/inbox`. */
export function UnreadPage() {
	useOsLocale();
	return (
		<PageShell title={germanCopy("Inbox", "Posteingang")} data-layout="list">
			<InboxJump />
			<InboxAccessRequests />
			<NeedsYouCard
				id={INBOX_NEEDS_YOU}
				limit={10}
				HandInCards={HandedInCards}
				inlineRuleApprovals
				beforeProposals={
					<div
						id={INBOX_UNREAD}
						tabIndex={-1}
						className="min-w-0 scroll-mt-4 outline-none"
					>
						<UnreadNotices />
					</div>
				}
			/>
		</PageShell>
	);
}
