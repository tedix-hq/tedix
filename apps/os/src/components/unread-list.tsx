import { CaretDown, Checks } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { WorkspaceUnreadItem } from "@tedix/api-contract/schemas/workspace-unread";
import type { ReactNode } from "react";
import { Alert, LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Empty } from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { ListSkeleton } from "@/components/list-skeleton";
import { ListLayout } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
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

function WorkspaceReadMenu({
	workspaceId,
	workspaceName,
}: {
	workspaceId: string;
	workspaceName: string;
}) {
	const mark = useMarkWorkspaceRead();
	return (
		<RowActionsMenu label={`Actions for ${workspaceName}`}>
			<DropdownMenuItem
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
			>
				Mark workspace as read
			</DropdownMenuItem>
		</RowActionsMenu>
	);
}

function NoticeTime({ item }: { item: WorkspaceUnreadItem }) {
	return (
		<time dateTime={item.occurredAt} title={absoluteTime(item.occurredAt)}>
			{relativeTime(item.occurredAt)}
		</time>
	);
}

function NoticeContext({ row }: { row: UnreadRow }) {
	return (
		<span className="flex flex-wrap items-center gap-x-2 gap-y-1">
			{unreadRowPreview(row)}
			{row.item.byAgent && row.item.kind !== "file" ? (
				<Badge variant="secondary">Agent</Badge>
			) : null}
		</span>
	);
}

function noticeColumns(workspaceId?: string): TableColumn<UnreadRow>[] {
	return [
		{
			header: "Notice",
			accessor: ({ item }) =>
				workspaceId ? (
					<Link
						className="line-clamp-2 wrap-anywhere"
						href={unreadItemHref(workspaceId, item)}
					>
						{unreadItemLabel(item)}
					</Link>
				) : null,
		},
		{
			header: "Source",
			headerClassName: "md:w-56",
			accessor: (row) => <NoticeContext row={row} />,
		},
		{
			header: "Received",
			headerClassName: "md:w-28",
			cellClassName: "whitespace-nowrap",
			accessor: ({ item }) => <NoticeTime item={item} />,
		},
	];
}

function NoticeTable({
	workspaceId,
	label,
	rows,
}: {
	workspaceId: string;
	label: string;
	rows: UnreadRow[];
}) {
	return (
		<DataTable
			data={rows}
			columns={noticeColumns(workspaceId)}
			rowKey={({ item }) => `${item.kind}:${item.id}`}
			scrollLabel={label}
			tableClassName="w-full table-fixed"
			collectionItem={(row) => (
				<li>
					<Link
						variant="collection"
						className="grid min-w-0 justify-items-start gap-1 px-4 py-3"
						href={unreadItemHref(workspaceId, row.item)}
					>
						<Text
							as="strong"
							role="control"
							weight="medium"
							className="line-clamp-2 wrap-anywhere"
						>
							{unreadItemLabel(row.item)}
						</Text>
						<Text
							as="span"
							role="caption"
							tone="secondary"
							className="flex flex-wrap items-center gap-x-2 gap-y-1"
						>
							<NoticeContext row={row} />
							<NoticeTime item={row.item} />
						</Text>
					</Link>
				</li>
			)}
		/>
	);
}

function AgentFileChanges({
	count,
	children,
}: {
	count: number;
	children: ReactNode;
}) {
	return (
		<Collapsible>
			<CollapsibleTrigger className="group/agent-files w-full justify-between rounded-none px-4 py-2">
				<span className="min-w-0 flex-1">
					{count} file {count === 1 ? "change" : "changes"} by agents
				</span>
				<CaretDown
					aria-hidden
					className="shrink-0 group-aria-expanded/agent-files:rotate-180 motion-safe:transition-transform"
					size={14}
				/>
			</CollapsibleTrigger>
			<CollapsibleContent>{children}</CollapsibleContent>
		</Collapsible>
	);
}

function UnreadRefreshWarning({
	className,
	retrying,
	onRetry,
}: {
	className?: string;
	retrying: boolean;
	onRetry: () => void;
}) {
	return (
		<Alert
			className={className}
			role="status"
			variant="warning"
			description="Unread items could not be refreshed."
			action={
				<Button
					disabled={retrying}
					onClick={onRetry}
					size="sm"
					variant="outline"
				>
					Retry
				</Button>
			}
		/>
	);
}

export function UnreadNotices() {
	const list = useQuery(unreadListQueryOptions());
	const markAll = useMarkAllRead();
	const groups = list.data?.groups ?? [];
	const refreshWarning = list.isRefetchError ? (
		<UnreadRefreshWarning
			retrying={list.isFetching}
			onRetry={() => void list.refetch()}
		/>
	) : null;
	return (
		<ListLayout
			aria-label="Unread notices"
			toolbar={
				<div className="flex w-full min-w-0 items-center justify-between gap-2">
					<Text as="h2" role="section">
						Unread notices
					</Text>
					{groups.length > 0 ? (
						<div className="flex shrink-0 items-center gap-2">
							<Text as="span" role="label" tone="secondary">
								{list.data?.total} unread
							</Text>
							<RowActionsMenu label="Unread notice actions">
								<DropdownMenuItem
									disabled={markAll.isPending}
									onClick={() =>
										markAll.mutate(
											{},
											{
												onError: () =>
													toast.error("Could not mark all items as read."),
											},
										)
									}
								>
									Mark all as read
								</DropdownMenuItem>
							</RowActionsMenu>
						</div>
					) : null}
				</div>
			}
		>
			{groups.length > 0 ? refreshWarning : null}
			{list.isLoadingError ? (
				<LoadError
					title="Unread notices could not be loaded"
					onRetry={() => list.refetch()}
					retrying={list.isFetching}
				/>
			) : groups.length === 0 ? (
				(refreshWarning ?? (
					<DataTable
						data={[]}
						columns={noticeColumns()}
						tableClassName="w-full table-fixed"
						scrollLabel="Unread notices"
						isLoading={list.isPending}
						loadingRows={3}
						emptyTitle="No unread notices"
						emptyMessage="Open a workspace to catch up on its conversations and files."
					/>
				))
			) : (
				[...groups]
					.sort((a, b) => groupAsksCount(b.items) - groupAsksCount(a.items))
					.map((group) => {
						const { rows, agentFiles } = orderUnreadItems(group.items);
						const name = sanitizeUntrustedText(group.workspaceName);
						return (
							<section
								key={group.workspaceId}
								aria-label={name}
								className="grid min-w-0 gap-2"
							>
								<div className="flex min-w-0 items-center justify-between gap-2">
									<Text
										as="h3"
										role="label"
										weight="semibold"
										className="min-w-0 wrap-anywhere"
									>
										{name}
									</Text>
									<div className="flex shrink-0 items-center gap-2">
										<Text as="span" role="label" tone="secondary">
											{group.items.length} unread
										</Text>
										<WorkspaceReadMenu
											workspaceId={group.workspaceId}
											workspaceName={name}
										/>
									</div>
								</div>
								{rows.length > 0 ? (
									<NoticeTable
										workspaceId={group.workspaceId}
										label={name}
										rows={rows}
									/>
								) : null}
								{agentFiles.length > 0 ? (
									<AgentFileChanges count={agentFiles.length}>
										<NoticeTable
											workspaceId={group.workspaceId}
											label={`File changes in ${name}`}
											rows={unreadRows(agentFiles)}
										/>
									</AgentFileChanges>
								) : null}
							</section>
						);
					})
			)}
		</ListLayout>
	);
}

/** Compact unread notices for the notification bell. */
export function UnreadList({ onNavigate }: { onNavigate?: () => void }) {
	const list = useQuery(unreadListQueryOptions());
	const markAll = useMarkAllRead();
	if (list.isPending)
		return (
			<div
				role="status"
				aria-label="Loading unread items"
				className="px-4 py-3"
			>
				<ListSkeleton rows={3} />
			</div>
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
		<UnreadRefreshWarning
			className="mx-4 mt-3 mb-2"
			retrying={list.isFetching}
			onRetry={() => void list.refetch()}
		/>
	) : null;
	if (list.data.groups.length === 0)
		return (
			refreshWarning ?? (
				<Empty
					appearance="inline"
					className="px-4! py-6!"
					icon={<Checks aria-hidden className="text-kumo-subtle" size={24} />}
					title="You're all caught up"
					description="New chat messages, agent results and file changes in workspaces you have opened show up here."
				/>
			)
		);
	return (
		<div className="grid grid-cols-[minmax(0,1fr)]">
			{refreshWarning}
			<div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 pt-3">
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
							</div>
							<ul className="m-0 grid grid-cols-[minmax(0,1fr)] list-none p-0 pb-1">
								{rows.map(({ item, count }) => (
									<li key={`${item.kind}:${item.id}`}>
										<Link
											className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-none px-4 py-2 text-kumo-default type-tedix-control"
											href={unreadItemHref(group.workspaceId, item)}
											onClick={onNavigate}
											variant="collection"
										>
											<span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)]">
												<span
													className="truncate"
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
										<AgentFileChanges count={agentFiles.length}>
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
										</AgentFileChanges>
									</li>
								) : null}
							</ul>
						</section>
					);
				})}
		</div>
	);
}
