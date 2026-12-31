import { PageShell } from "@/components/kumo/page-shell";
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
			<InboxAccessRequests />
			<NeedsYouCard
				limit={10}
				HandInCards={HandedInCards}
				inlineRuleApprovals
				beforeProposals={<UnreadNotices />}
			/>
		</PageShell>
	);
}
