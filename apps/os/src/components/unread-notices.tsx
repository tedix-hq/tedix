import { useQuery } from "@tanstack/react-query";
import type { WorkspaceUnreadItem } from "@tedix/api-contract/schemas/workspace-unread";
import { LoadError } from "@/components/kumo/alert";
import { DataTable, type TableColumn } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import { Link } from "@/components/kumo/link";
import { Empty } from "@/components/kumo/empty";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Text } from "@/components/kumo/text";
import { AccessRequests } from "@/components/access-requests";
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
import { UnreadAskBadge, useUnreadView } from "@/components/unread-view";
import { settingsPagePath } from "@/lib/os-settings-pages";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useToday } from "@/lib/use-today";
import { useOsLocale } from "@/lib/use-os-locale";
import { germanCopy } from "@/shared/os-copy-de";
import {
	SHARES_GROUP,
	TEAM_GROUP,
	TASK_NEWS_GROUP,
	unreadListQueryOptions,
	unreadNoticeCountLabel,
	unreadNoticeGroups,
	useMarkAllRead,
	useMarkWorkspaceRead,
} from "@/lib/workspace-unread";

/** Clears one group: a workspace, the shares, or the task news under "Work". */
function GroupReadMenu({ groupId, name }: { groupId: string; name: string }) {
	const workspace = useMarkWorkspaceRead();
	const all = useMarkAllRead();
	const only =
		groupId === TASK_NEWS_GROUP
			? "tasks"
			: groupId === SHARES_GROUP
				? "shares"
				: groupId === TEAM_GROUP
					? "team"
					: undefined;
	const onError = () =>
		toast.error(
			germanCopy(
				`Could not mark ${name} as read.`,
				`„${name}“ konnte nicht als gelesen markiert werden.`,
			),
		);
	return (
		<RowActionsMenu
			label={germanCopy(`Actions for ${name}`, `Aktionen für „${name}“`)}
		>
			<DropdownMenuItem
				disabled={workspace.isPending || all.isPending}
				onClick={() =>
					only
						? all.mutate({ only }, { onError })
						: workspace.mutate(
								{ workspaceId: groupId, target: { type: "all" } },
								{ onError },
							)
				}
			>
				{germanCopy(`Mark ${name} as read`, `„${name}“ als gelesen markieren`)}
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

function NoticeReason({ item }: { item: WorkspaceUnreadItem }) {
	if (item.kind !== "task_comment") return null;
	return (
		<Text as="span" role="caption" tone="secondary" className="block">
			{germanCopy("You follow this task.", "Du folgst dieser Aufgabe.")}
		</Text>
	);
}

function noticeColumns(workspaceId: string): TableColumn<UnreadRow>[] {
	return [
		{
			header: germanCopy("Notice", "Mitteilung"),
			cellClassName: "whitespace-normal",
			accessor: ({ item }) => (
				<Link
					variant="record"
					className="block"
					href={unreadItemHref(workspaceId, item)}
				>
					<span className="line-clamp-2 wrap-anywhere">
						{unreadItemLabel(item)}
					</span>
				</Link>
			),
		},
		{
			header: germanCopy("What happened", "Was passiert ist"),
			headerClassName: "md:w-80",
			cellClassName: "whitespace-normal",
			accessor: (row) => (
				<>
					<span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
						<UnreadAskBadge item={row.item} />
						<span className="wrap-anywhere">{unreadRowPreview(row)}</span>
					</span>
					<NoticeReason item={row.item} />
				</>
			),
		},
		{
			header: germanCopy("Received", "Erhalten"),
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
						<Text
							as="span"
							role="caption"
							tone="secondary"
							className="flex flex-wrap items-center gap-x-2 gap-y-1"
						>
							<UnreadAskBadge item={row.item} />
							{unreadRowPreview(row)}
							<NoticeTime item={row.item} />
						</Text>
						<NoticeReason item={row.item} />
					</Link>
				</li>
			)}
		/>
	);
}

/** People waiting for an answer come before everything else in the Inbox. */
export function InboxAccessRequests() {
	const requests = useQuery(unreadListQueryOptions()).data?.accessRequests;
	return requests?.length ? (
		<LayerCard>
			<LayerCardPrimary className="gap-0 p-0">
				<AccessRequests requests={requests} />
			</LayerCardPrimary>
		</LayerCard>
	) : null;
}

export function UnreadNotices() {
	useOsLocale();
	useToday();
	const list = useQuery(unreadListQueryOptions());
	const markAll = useMarkAllRead();
	const { groups, views, filtered } = useUnreadView(
		unreadNoticeGroups(list.data),
		list.data?.partial,
	);
	const requests = list.data?.accessRequests ?? [];
	const refreshWarning = list.isRefetchError ? (
		<UnreadRefreshWarning
			retrying={list.isFetching}
			onRetry={() => void list.refetch()}
		/>
	) : null;
	return (
		<LayerCard
			render={
				<section
					aria-label={germanCopy("Unread notices", "Ungelesene Mitteilungen")}
				/>
			}
		>
			<LayerCardSecondary className="flex flex-wrap items-center justify-between gap-2">
				<Text as="h2" role="label" weight="semibold" tone="strong">
					{germanCopy("Unread notices", "Ungelesene Mitteilungen")}
				</Text>
				{list.data ? (
					<div className="flex shrink-0 items-center gap-2">
						{groups.length > 0 ? (
							<Text as="span" role="label" tone="secondary">
								{unreadNoticeCountLabel(
									list.data.total - requests.length,
									list.data.partial,
								)}
							</Text>
						) : null}
						<RowActionsMenu
							label={germanCopy(
								"Unread notice actions",
								"Aktionen für ungelesene Mitteilungen",
							)}
						>
							<DropdownMenuItem
								// It would also clear the notices a filter hides.
								disabled={markAll.isPending || filtered || groups.length === 0}
								onClick={() =>
									markAll.mutate(
										{},
										{
											onError: () =>
												toast.error(
													germanCopy(
														"Could not mark all items as read.",
														"Die Mitteilungen konnten nicht als gelesen markiert werden.",
													),
												),
										},
									)
								}
							>
								{germanCopy("Mark all as read", "Alle als gelesen markieren")}
							</DropdownMenuItem>
							<DropdownMenuLinkItem href={settingsPagePath("notifications")}>
								{germanCopy(
									"Notification settings",
									"Benachrichtigungseinstellungen",
								)}
							</DropdownMenuLinkItem>
						</RowActionsMenu>
					</div>
				) : null}
			</LayerCardSecondary>
			<LayerCardPrimary className="gap-0 p-0">
				{refreshWarning}
				{views ? <div className="min-w-0 px-4 pt-3">{views}</div> : null}
				{list.isLoadingError ? (
					<LoadError
						title={germanCopy(
							"Unread notices could not be loaded",
							"Ungelesene Mitteilungen konnten nicht geladen werden",
						)}
						onRetry={() => list.refetch()}
						retrying={list.isFetching}
					/>
				) : list.isPending ? (
					<div
						aria-busy="true"
						aria-label={germanCopy(
							"Loading unread notices",
							"Ungelesene Mitteilungen werden geladen",
						)}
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
							title={germanCopy(
								"No unread notices",
								"Keine ungelesenen Mitteilungen",
							)}
							description={germanCopy(
								"Workspace news and updates you follow appear here.",
								"Hier erscheinen Neuigkeiten aus Arbeitsbereichen und Meldungen, denen du folgst.",
							)}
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
											{germanCopy(
												`${group.items.length} unread`,
												`${group.items.length} ungelesen`,
											)}
										</Text>
										{filtered ? null : (
											<GroupReadMenu groupId={group.workspaceId} name={name} />
										)}
									</div>
								</div>
								{group.workspaceId === TASK_NEWS_GROUP ? (
									<Text
										as="p"
										role="caption"
										tone="secondary"
										className="px-4 pb-2"
									>
										{germanCopy(
											"To mute a task, open it and choose More task actions → Task updates. Mentions and review requests still reach you.",
											"Um eine Aufgabe stummzuschalten, öffne sie und wähle „Weitere Aufgabenaktionen“ → „Aufgabenmeldungen“. Erwähnungen und Prüfanfragen erhältst du weiterhin.",
										)}{" "}
										<Link href={settingsPagePath("notifications")}>
											{germanCopy(
												"Change Inbox settings",
												"Posteingang einstellen",
											)}
										</Link>
									</Text>
								) : null}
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
											label={germanCopy(
												`File changes in ${name}`,
												`Dateiänderungen in „${name}“`,
											)}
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
