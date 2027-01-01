import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { needsYouLabel, useNeedsYou } from "@/lib/use-needs-you";
import { unreadListQueryOptions } from "@/lib/workspace-unread";
import { germanCopy } from "@/shared/os-copy-de";

export const INBOX_NEEDS_YOU = "inbox-needs-you";
export const INBOX_UNREAD = "inbox-unread";

function jumpTo(id: string) {
	const section = document.getElementById(id);
	section?.scrollIntoView({ block: "start" });
	// The next Tab continues inside the section.
	section?.focus({ preventScroll: true });
}

/**
 * Both Inbox lists with their counts, so a long first list cannot hide that
 * the second has something new. With one of them empty there is no need.
 */
export function InboxJump() {
	const { count, more } = useNeedsYou();
	const list = useQuery(unreadListQueryOptions()).data;
	const unread = list ? list.total - (list.accessRequests?.length ?? 0) : 0;
	if (count === 0 || unread <= 0) return null;
	return (
		<nav
			aria-label={germanCopy("Inbox sections", "Bereiche im Posteingang")}
			className="flex min-w-0 flex-wrap gap-2"
		>
			<Button
				size="sm"
				variant="outline"
				onClick={() => jumpTo(INBOX_NEEDS_YOU)}
			>
				{germanCopy("Needs you", "Wartet auf dich")}
				<Badge variant="warning" className="tabular-nums">
					{needsYouLabel(count, more)}
				</Badge>
			</Button>
			<Button size="sm" variant="outline" onClick={() => jumpTo(INBOX_UNREAD)}>
				{germanCopy("Unread notices", "Ungelesene Mitteilungen")}
				<Badge variant="secondary" className="tabular-nums">
					{`${unread}${list?.partial ? "+" : ""}`}
				</Badge>
			</Button>
		</nav>
	);
}
