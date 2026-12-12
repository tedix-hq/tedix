import { CaretDown, Checks } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { WorkspaceUnreadItem } from "@tedix/api-contract/schemas/workspace-unread";
import { Alert, LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Empty } from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { cn } from "@/lib/utils";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import {
	unreadListQueryOptions,
	useMarkAllRead,
	useMarkWorkspaceRead,
} from "@/lib/workspace-unread";

const CHAT_LABELS: Record<
	Exclude<WorkspaceUnreadItem["kind"], "file">,
	string
> = {
	message: "New chat message",
	agent_reply: "An agent replied in chat",
	agent_stopped: "An agent run stopped before it finished",
	needs_decision: "An agent is waiting for your decision",
};

/** Where an unread row opens: the conversation it happened in, or the file. */
export function unreadItemHref(
	workspaceId: string,
	item: WorkspaceUnreadItem,
): string {
	const search = new URLSearchParams();
	if (item.kind === "file" && item.outputId) {
		search.set("workpiece", `output:${item.outputId}`);
		search.set("pane", "workpiece");
	} else {
		if (item.conversationId) search.set("conversation", item.conversationId);
		search.set("pane", "chat");
	}
	return `/workspace/${workspaceId}?${search}`;
}

function unreadItemLabel(item: WorkspaceUnreadItem): string {
	if (item.kind !== "file") return CHAT_LABELS[item.kind];
	const title = sanitizeUntrustedText(item.title ?? "A file");
	return `${title} was changed`;
}

export type UnreadRow = {
	/** The newest unread item of the conversation or file. */
	item: WorkspaceUnreadItem;
	/** How many unread items the row stands for. */
	count: number;
};

/**
 * One row per conversation and per file, newest first. Chat items that name
 * no conversation stay separate rows.
 */
function unreadRows(items: readonly WorkspaceUnreadItem[]): UnreadRow[] {
	const rows: UnreadRow[] = [];
	const byConversation = new Map<string, UnreadRow>();
	for (const item of items) {
		const conversationId =
			item.kind === "file" ? undefined : item.conversationId;
		const known = conversationId && byConversation.get(conversationId);
		if (known) {
			known.count += 1;
			continue;
		}
		const row = { item, count: 1 };
		if (conversationId) byConversation.set(conversationId, row);
		rows.push(row);
	}
	return rows;
}

/** The second line of a row: what kind of thing is new. */
function unreadRowPreview({ item, count }: UnreadRow): string {
	if (item.kind === "file")
		return `File · changed by ${item.byAgent ? "an agent" : "a teammate"}`;
	return `Conversation · ${count} new`;
}

/** Rows that ask something of the person, then the rest, then files agents changed. */
function orderUnreadItems(items: readonly WorkspaceUnreadItem[]): {
	rows: UnreadRow[];
	agentFiles: WorkspaceUnreadItem[];
} {
	const agentFiles = items.filter((i) => i.kind === "file" && i.byAgent);
	const asks = (i: WorkspaceUnreadItem) =>
		i.kind === "needs_decision" || i.kind === "agent_stopped";
	const rest = items.filter((i) => !(i.kind === "file" && i.byAgent));
	// A decision keeps its own row, even in a conversation with other news.
	const rows = [
		...unreadRows(rest.filter(asks)),
		...unreadRows(rest.filter((i) => !asks(i))),
	];
	return { rows, agentFiles };
}

function groupAsksCount(items: readonly WorkspaceUnreadItem[]): number {
	return items.filter((i) => i.kind === "needs_decision").length;
}

function MarkWorkspaceRead({
	workspaceId,
	workspaceName,
}: {
	workspaceId: string;
	workspaceName: string;
}) {
	const mark = useMarkWorkspaceRead();
	return (
		<Button
			aria-label={`Mark ${workspaceName} as read`}
			className="ms-auto shrink-0"
			disabled={mark.isPending}
			onClick={() =>
				mark.mutate(
					{ workspaceId, target: { type: "all" } },
					{
						onError: () =>
							toast.error(`Could not mark ${workspaceName} as read.`),
					},
				)
			}
			size="sm"
			variant="ghost"
		>
			Mark as read
		</Button>
	);
}

/**
 * Everything new across the person's workspaces, newest first, grouped by
 * workspace with one row per conversation and file. `page` is the full Inbox
 * page: wrapping titles and "Mark as read" on each workspace.
 */
export function UnreadList({
	onNavigate,
	page = false,
}: {
	onNavigate?: () => void;
	page?: boolean;
}) {
	const list = useQuery(unreadListQueryOptions());
	const markAll = useMarkAllRead();
	if (list.isPending)
		return (
			<Text className="m-0 px-4 py-6" role="label" tone="secondary">
				Checking what is new…
			</Text>
		);
	if (list.isLoadingError)
		return (
			<LoadError
				className="m-4"
				title="Unread items could not be loaded."
				onRetry={() => list.refetch()}
				retrying={list.isFetching}
			/>
		);
	const refreshWarning = list.isRefetchError ? (
		<Alert
			className="mx-4 mt-3 mb-2"
			role="status"
			variant="warning"
			description="Unread items could not be refreshed."
			action={
				<Button
					disabled={list.isFetching}
					onClick={() => void list.refetch()}
					size="sm"
					variant="outline"
				>
					Retry
				</Button>
			}
		/>
	) : null;
	if (list.data.groups.length === 0)
		return (
			refreshWarning ?? (
				<Empty
					appearance="inline"
					className="px-4! py-6!"
					icon={<Checks aria-hidden className="text-kumo-subtle" size={24} />}
					title={page ? "No unread notices" : "You're all caught up"}
					description="New chat messages, agent results and file changes in workspaces you have opened show up here."
				/>
			)
		);
	return (
		<div className="grid grid-cols-[minmax(0,1fr)]">
			{refreshWarning}
			<div
				className={cn(
					"flex min-w-0 flex-wrap items-center justify-between gap-2 px-4",
					page ? "border-kumo-hairline border-b py-2" : "pt-3",
				)}
			>
				<Text as="p" className="m-0" role="label" tone="secondary">
					{list.data.total} unread
				</Text>
				<Button
					disabled={markAll.isPending}
					onClick={() =>
						markAll.mutate(
							{},
							{
								onError: () => toast.error("Could not mark all items as read."),
							},
						)
					}
					size="sm"
					variant="ghost"
				>
					Mark all as read
				</Button>
			</div>
			{[...list.data.groups]
				.sort((a, b) => groupAsksCount(b.items) - groupAsksCount(a.items))
				.map((group) => {
					const { rows, agentFiles } = orderUnreadItems(group.items);
					return (
						<section
							aria-label={`${group.workspaceName}: ${group.items.length} unread`}
							className="border-b border-kumo-hairline last:border-b-0"
							key={group.workspaceId}
						>
							<div className="flex min-w-0 items-center gap-2 px-4 pb-1 pt-3">
								<h3 className="m-0 flex min-w-0 items-center gap-2 text-kumo-subtle type-tedix-caption font-semibold">
									<span className="min-w-0 wrap-anywhere">
										{sanitizeUntrustedText(group.workspaceName)}
									</span>
									<span className="shrink-0 tabular-nums font-normal">
										{group.items.length}
									</span>
								</h3>
								{page ? (
									<MarkWorkspaceRead
										workspaceId={group.workspaceId}
										workspaceName={sanitizeUntrustedText(group.workspaceName)}
									/>
								) : null}
							</div>
							<ul className="m-0 grid grid-cols-[minmax(0,1fr)] list-none p-0 pb-1">
								{rows.map(({ item, count }) => (
									<li key={`${item.kind}:${item.id}`}>
										<Link
											className={cn(
												"flex w-full min-w-0 items-center gap-2 rounded-none px-4 text-kumo-default type-tedix-control",
												page ? "min-h-12 py-2" : "min-h-11 py-2",
											)}
											href={unreadItemHref(group.workspaceId, item)}
											onClick={onNavigate}
											variant="collection"
										>
											<span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)]">
												<span
													className={
														page ? "line-clamp-2 wrap-anywhere" : "truncate"
													}
													title={unreadItemLabel(item)}
												>
													{unreadItemLabel(item)}
												</span>
												<span className="truncate text-kumo-subtle type-tedix-label">
													{unreadRowPreview({ item, count })}
												</span>
											</span>
											{item.byAgent ? (
												<Badge className="shrink-0" variant="secondary">
													Agent
												</Badge>
											) : null}
											<time
												className="shrink-0 text-kumo-subtle type-tedix-label"
												dateTime={item.occurredAt}
												title={absoluteTime(item.occurredAt)}
											>
												{relativeTime(item.occurredAt)}
											</time>
										</Link>
									</li>
								))}
								{agentFiles.length > 0 ? (
									<li>
										<Collapsible>
											<CollapsibleTrigger className="group/agent-files w-full justify-between rounded-none px-4 py-2">
												<span className="min-w-0 flex-1">
													{agentFiles.length} file{" "}
													{agentFiles.length === 1 ? "change" : "changes"} by
													agents
												</span>
												<CaretDown
													aria-hidden
													className="shrink-0 group-aria-expanded/agent-files:rotate-180 motion-safe:transition-transform"
													size={14}
												/>
											</CollapsibleTrigger>
											<CollapsibleContent>
												<ul className="m-0 grid list-none p-0">
													{unreadRows(agentFiles).map(({ item }) => (
														<li key={`${item.kind}:${item.id}`}>
															<Link
																className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-none px-4 py-2 text-kumo-default type-tedix-control"
																href={unreadItemHref(group.workspaceId, item)}
																onClick={onNavigate}
																variant="collection"
															>
																<span className="min-w-0 flex-1 wrap-anywhere">
																	{unreadItemLabel(item)}
																</span>
																<time
																	className="shrink-0 text-kumo-subtle type-tedix-label"
																	dateTime={item.occurredAt}
																	title={absoluteTime(item.occurredAt)}
																>
																	{relativeTime(item.occurredAt)}
																</time>
															</Link>
														</li>
													))}
												</ul>
											</CollapsibleContent>
										</Collapsible>
									</li>
								) : null}
							</ul>
						</section>
					);
				})}
		</div>
	);
}
