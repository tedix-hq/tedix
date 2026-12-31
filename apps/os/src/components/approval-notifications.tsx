import { ShieldCheck } from "@phosphor-icons/react";
import { WithTooltip } from "@/components/kumo/tooltip";
import { lazy, type RefObject, Suspense, useState } from "react";
import { UnreadDot } from "@/components/unread-badge";
import { useUnreadNoticeCount } from "@/lib/workspace-unread";
import { needsYouLabel, needsYouText, useNeedsYou } from "@/lib/use-needs-you";
import { ListSkeleton } from "@/components/list-skeleton";
import type { ActivityTab } from "@/components/approval-notifications-scope";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { germanCopy } from "@/shared/os-copy-de";
import {
	PopoverContent,
	PopoverDescription,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";

const loadPanel = () => import("@/components/approval-notifications-panel");
const ActivityPanel = lazy(async () => ({
	default: (await loadPanel()).ActivityPanel,
}));
/** Pointing at the button is enough warning to have the panel ready. */
const preloadPanel = () => void loadPanel().catch(() => undefined);

export function ApprovalNotifications({
	conversationId = null,
	workspaceId = null,
	overflow,
}: {
	conversationId?: string | null;
	workspaceId?: string | null;
	overflow?: {
		anchor: RefObject<HTMLButtonElement | null>;
		open: boolean;
		onOpenChange: (open: boolean) => void;
	};
}) {
	const [open, setOpen] = useState(false);
	const needsYou = useNeedsYou();
	const { count } = needsYou;
	const [tab, setTab] = useState<ActivityTab>();
	const { count: unread, partial } = useUnreadNoticeCount();
	const hasUnread = unread > 0;
	const title = germanCopy(
		"Activity and approvals",
		"Aktivitäten und Freigaben",
	);
	const attentionLabel = `${title}: ${needsYouText(count, needsYou.more)}`;
	const unreadCount = `${unread}${partial ? germanCopy(" or more", " oder mehr") : ""}`;
	const unreadLabel =
		unread === 1 && !partial
			? germanCopy("unread notice", "ungelesene Mitteilung")
			: germanCopy("unread notices", "ungelesene Mitteilungen");
	// Nothing to decide but something new: open on what is new.
	const openPanel = (next: boolean) => {
		if (next) setTab(count === 0 && hasUnread ? "unread" : "review");
		if (overflow) overflow.onOpenChange(next);
		else setOpen(next);
	};

	return (
		<PopoverRoot open={overflow?.open ?? open} onOpenChange={openPanel}>
			{!overflow && (
				<WithTooltip label={attentionLabel}>
					<PopoverTrigger
						render={
							<Button
								aria-label={
									hasUnread
										? `${attentionLabel}, ${unreadCount} ${unreadLabel}`
										: attentionLabel
								}
								className="relative"
								onFocus={preloadPanel}
								onPointerEnter={preloadPanel}
								size="icon-sm"
								variant="ghost"
							>
								<ShieldCheck
									size={16}
									weight={count > 0 ? "bold" : "regular"}
								/>
								{count > 0 ? (
									<Badge className="absolute left-4 -top-1.5 max-sm:top-1 max-sm:left-auto max-sm:right-1 coarse:top-1 coarse:left-auto coarse:right-1 h-4 min-w-4 justify-center rounded-full px-1 tabular-nums">
										{needsYouLabel(count, needsYou.more)}
									</Badge>
								) : hasUnread ? (
									// Notices ask nothing of the person: a quiet dot, never a count.
									<span className="absolute -right-0.5 -top-0.5 max-sm:top-1.5 max-sm:right-1.5 coarse:top-1.5 coarse:right-1.5">
										<UnreadDot
											label={germanCopy(
												"Unread notices",
												"Ungelesene Mitteilungen",
											)}
										/>
									</span>
								) : null}
							</Button>
						}
					/>
				</WithTooltip>
			)}
			<PopoverContent
				anchor={overflow?.anchor}
				finalFocus={overflow?.anchor}
				align="end"
				className="flex w-[min(28rem,calc(100vw-2rem))] max-h-[min(40rem,var(--available-height))] flex-col gap-0 overflow-hidden p-0"
				data-approvals-popover=""
				side="bottom"
			>
				<Suspense fallback={<ListSkeleton />}>
					<ActivityPanel
						conversationId={conversationId}
						heading={(summary) => (
							<>
								<PopoverTitle className="m-0 font-semibold text-kumo-default type-tedix-body">
									{title}
								</PopoverTitle>
								<PopoverDescription className="m-0 text-kumo-subtle type-tedix-label">
									{summary}
								</PopoverDescription>
							</>
						)}
						onClose={() => openPanel(false)}
						onTabChange={setTab}
						tab={tab ?? (count === 0 && hasUnread ? "unread" : "review")}
						workspaceId={workspaceId}
					/>
				</Suspense>
			</PopoverContent>
		</PopoverRoot>
	);
}
