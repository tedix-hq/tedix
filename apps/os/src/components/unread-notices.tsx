import { useQuery } from "@tanstack/react-query";
import type { WorkspaceUnreadItem } from "@tedix/api-contract/schemas/workspace-unread";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { DataTable, type TableColumn } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Link } from "@/components/kumo/link";
import { Empty } from "@/components/kumo/empty";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { toast } from "@/components/kumo/toast";
import { unreadItemHref } from "@/components/unread-item-href";
import {
	AgentFileChanges,
	UnreadRefreshWarning,
} from "@/components/unread-notice-parts";
import {
	orderUnreadItems,
	unreadItemLabel,
	type UnreadRow,
	unreadRowPreview,
	unreadRows,
} from "@/components/unread-rows";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import {
	unreadListQueryOptions,
	unreadNoticeGroups,
	useMarkAllRead,
	useMarkWorkspaceRead,
} from "@/lib/workspace-unread";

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

function StoppedNoticeDetail({ item }: { item: WorkspaceUnreadItem }) {
	if (item.kind !== "agent_stopped") return null;
	return (
		<Text
			as="span"
			role="caption"
			tone="secondary"
			className="block wrap-anywhere"
		>
			<time dateTime={item.occurredAt}>{absoluteTime(item.occurredAt)}</time>
			{" · Notice #"}
			{item.id}
		</Text>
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

function noticeColumns(workspaceId: string): TableColumn<UnreadRow>[] {
	return [
		{
			header: "Notice",
			accessor: ({ item }) => (
				<Link
					variant="record"
					className="block"
					href={unreadItemHref(workspaceId, item)}
				>
					<span className="line-clamp-2 wrap-anywhere">
						{unreadItemLabel(item)}
					</span>
					<StoppedNoticeDetail item={item} />
				</Link>
			),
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
						className="flex w-full min-w-0 flex-col items-start gap-1 rounded-none px-4 py-3"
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
						<StoppedNoticeDetail item={row.item} />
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

export function UnreadNotices() {
	const list = useQuery(unreadListQueryOptions());
	const markAll = useMarkAllRead();
	// Pending approvals have their own row above, independent of unread state.
	const groups = unreadNoticeGroups(list.data).flatMap((group) => {
		const items = group.items.filter((item) => item.kind !== "needs_decision");
		return items.length ? [{ ...group, items }] : [];
	});
	const total = groups.reduce((sum, group) => sum + group.items.length, 0);
	const refreshWarning = list.isRefetchError ? (
		<UnreadRefreshWarning
			retrying={list.isFetching}
			onRetry={() => void list.refetch()}
		/>
	) : null;
	return (
		<LayerCard render={<section aria-label="Unread notices" />}>
			<LayerCardSecondary className="flex items-center justify-between gap-2">
				<Text as="h2" role="label" weight="semibold" tone="strong">
					Unread notices
				</Text>
				{groups.length > 0 ? (
					<div className="flex shrink-0 items-center gap-2">
						<Text as="span" role="label" tone="secondary">
							{total} unread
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
			</LayerCardSecondary>
			<LayerCardPrimary className="gap-0 p-0">
				{refreshWarning}
				{list.isLoadingError ? (
					<LoadError
						title="Unread notices could not be loaded"
						onRetry={() => list.refetch()}
						retrying={list.isFetching}
					/>
				) : list.isPending ? (
					<div
						aria-busy="true"
						aria-label="Loading unread notices"
						className="px-4 py-3"
						role="status"
					>
						<ListSkeleton rows={2} rowClassName="h-10" />
					</div>
				) : groups.length === 0 ? (
					!refreshWarning && (
						<Empty
							appearance="inline"
							className="px-4! py-4!"
							title="No unread notices"
							description="Open a workspace to catch up on its chats and files."
						/>
					)
				) : (
					groups.map((group) => {
						const { rows, agentFiles } = orderUnreadItems(group.items);
						const name = sanitizeUntrustedText(group.workspaceName);
						return (
							<section
								key={group.workspaceId}
								aria-label={name}
								className="min-w-0 border-kumo-hairline border-b last:border-b-0"
							>
								<div className="flex min-w-0 items-center justify-between gap-2 px-4 pt-3 pb-1">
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
										{group.workspaceId !== "work" ? (
											<WorkspaceReadMenu
												workspaceId={group.workspaceId}
												workspaceName={name}
											/>
										) : null}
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
									<AgentFileChanges
										count={agentFiles.length}
										example={
											agentFiles[0]?.title
												? unreadItemLabel(agentFiles[0])
												: undefined
										}
									>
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
			</LayerCardPrimary>
		</LayerCard>
	);
}
