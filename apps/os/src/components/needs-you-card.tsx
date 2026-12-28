import { useQuery } from "@tanstack/react-query";
import { workspaceChatApprovalsQueryOptions } from "@/lib/workspace-unread";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Empty } from "@/components/kumo/empty";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { ListSkeleton } from "@/components/list-skeleton";
import { Text } from "@/components/kumo/text";
import { needsYouLabel } from "@/lib/use-needs-you";
import { useOmitRefused } from "@/lib/use-omit-refused";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { workHref, type NeedsYouType } from "@/lib/work-home-search";
import { useNeedsYouList } from "./use-needs-you-list";

const needsYouHref = workHref({ tab: "needs-you" });

const actions: Record<NeedsYouType, { label: string; variant: BadgeVariant }> =
	{
		decisions: { label: "Decide", variant: "warning" },
		approvals: { label: "Approve", variant: "warning" },
		questions: { label: "Answer", variant: "warning" },
		proposed: { label: "Review", variant: "info" },
	};

/** Home and Inbox show pending chat approvals alongside the Work queue. */
export function NeedsYouCard({ limit }: { limit: number }) {
	const list = useNeedsYouList();
	const chatApprovals = useOmitRefused()(
		useQuery(workspaceChatApprovalsQueryOptions()),
	);
	const chats = chatApprovals.data?.chats ?? [];
	const shown = list.rows.slice(0, limit);
	const total = list.total + chats.length;
	const pending = !list.ready || list.settling || chatApprovals.isPending;
	const failed = list.failed || list.partial || chatApprovals.isError;
	const more = list.more || chatApprovals.data?.partial;
	const rows = [
		...chats.map((chat) => ({
			key: `chat-approval:${chat.workspaceId}:${chat.conversationId}`,
			title: chat.title,
			detail: [
				chat.conversationTitle || "Untitled chat",
				chat.workspaceName,
				...(chat.count > 1 ? [`${chat.count} changes waiting`] : []),
			].join(" · "),
			href: `/workspace/${chat.workspaceId}?${new URLSearchParams({
				pane: "chat",
				conversation: chat.conversationId,
				chatApproval: chat.approvalId,
			})}`,
			type: "approvals" as const,
		})),
		...shown.map((row) => ({ ...row, detail: null })),
	];
	// One kind of request needs no pill on every row; the heading says it.
	const mixed = new Set(rows.map((row) => row.type)).size > 1;
	return (
		<LayerCard data-needs-you="">
			<LayerCardSecondary className="flex min-w-0 flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">
					<Text as="h2" role="label" weight="semibold" tone="strong">
						Needs you
					</Text>
					{total > 0 && (
						<Badge variant="warning" className="tabular-nums">
							{needsYouLabel(total, Boolean(more) || failed || pending)}
						</Badge>
					)}
					{pending && !failed && rows.length > 0 && (
						<Text
							as="span"
							role="caption"
							tone="secondary"
							className="truncate max-sm:sr-only"
							aria-live="polite"
						>
							Checking for requests…
						</Text>
					)}
				</div>
				<Link href={needsYouHref} variant="navigation">
					Open in Work
				</Link>
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				{failed && (
					<LoadError
						title="Some requests could not be loaded"
						error={chatApprovals.error ?? list.error}
						onRetry={() => Promise.all([list.retry(), chatApprovals.refetch()])}
					/>
				)}
				{chatApprovals.data?.partial && (
					<Text as="p" className="px-4 py-3" tone="secondary">
						Some chat approvals may be missing.
					</Text>
				)}
				{rows.length > 0 ? (
					<ul className="m-0 grid list-none divide-y divide-kumo-hairline p-0">
						{rows.map((row) => {
							const { label, variant } = actions[row.type];
							return (
								<li key={row.key} className="min-w-0">
									<Link
										className="flex w-full min-w-0 items-center gap-3 rounded-none px-4 py-2.5"
										href={row.href}
										variant="collection"
									>
										<span className="grid min-w-0 flex-1 wrap-anywhere">
											<Text as="span" role="control">
												{sanitizeUntrustedText(row.title)}
											</Text>
											{row.detail && (
												<Text as="span" role="caption" tone="secondary">
													{sanitizeUntrustedText(row.detail)}
												</Text>
											)}
										</span>
										{mixed && (
											<Badge className="shrink-0" variant={variant}>
												{label}
											</Badge>
										)}
									</Link>
								</li>
							);
						})}
					</ul>
				) : list.total > 0 ? (
					<Text as="p" className="px-4 py-3" tone="secondary">
						Open Work to review the waiting proposals.
					</Text>
				) : pending && !failed ? (
					<div
						aria-busy="true"
						aria-label="Loading requests"
						className="px-4 py-1"
					>
						<ListSkeleton rows={Math.min(limit, 5)} rowClassName="h-9" />
					</div>
				) : !failed && !more ? (
					<Empty
						appearance="inline"
						className="px-4! py-4!"
						title="Nothing needs you"
					/>
				) : null}
			</LayerCardPrimary>
		</LayerCard>
	);
}
