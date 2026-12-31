import { Checks } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { AccessRequests } from "@/components/access-requests";
import { ListSkeleton } from "@/components/list-skeleton";
import { unreadItemHref } from "@/components/unread-item-href";
import {
	AgentFileChanges,
	UnreadRefreshWarning,
} from "@/components/unread-notice-parts";
import {
	orderUnreadItems,
	unreadItemLabel,
	unreadRowPreview,
	unreadRows,
} from "@/components/unread-rows";
import { UnreadAskBadge, useUnreadView } from "@/components/unread-view";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useToday } from "@/lib/use-today";
import { germanCopy } from "@/shared/os-copy-de";
import {
	unreadListQueryOptions,
	unreadNoticeCountLabel,
	unreadNoticeGroups,
	useMarkAllRead,
} from "@/lib/workspace-unread";

/** Compact unread notices for the notification bell. */
export function UnreadList({ onNavigate }: { onNavigate?: () => void }) {
	useToday();
	const list = useQuery(unreadListQueryOptions());
	const markAll = useMarkAllRead();
	const all = unreadNoticeGroups(list.data);
	const { groups, views, filtered } = useUnreadView(all, list.data?.partial);
	if (list.isPending)
		return (
			<div
				role="status"
				aria-label={germanCopy(
					"Loading unread items",
					"Ungelesene Mitteilungen werden geladen",
				)}
				className="px-4 py-3"
			>
				<ListSkeleton rows={3} />
			</div>
		);
	if (list.isLoadingError)
		return (
			<LoadError
				className="m-4 w-auto"
				title={germanCopy(
					"Unread items could not be loaded.",
					"Ungelesene Mitteilungen konnten nicht geladen werden.",
				)}
				onRetry={() => list.refetch()}
				retrying={list.isFetching}
			/>
		);
	const refreshWarning = list.isRefetchError ? (
		<UnreadRefreshWarning
			className="mx-4 mt-3 mb-2 w-auto"
			retrying={list.isFetching}
			onRetry={() => void list.refetch()}
		/>
	) : null;
	const requests = list.data.accessRequests ?? [];
	if (groups.length === 0 && requests.length === 0)
		return (
			refreshWarning ?? (
				<Empty
					appearance="inline"
					className="px-4! py-6!"
					icon={<Checks aria-hidden className="text-kumo-subtle" size={24} />}
					title={germanCopy(
						"You're all caught up",
						"Du bist auf dem Laufenden",
					)}
					description={germanCopy(
						"Task mentions, updates you follow, and news from workspaces appear here.",
						"Hier erscheinen Erwähnungen in Aufgaben, Meldungen, denen du folgst, und Neuigkeiten aus Arbeitsbereichen.",
					)}
				/>
			)
		);
	return (
		<div className="grid grid-cols-[minmax(0,1fr)]">
			{refreshWarning}
			<AccessRequests requests={requests} />
			<div
				hidden={groups.length === 0}
				className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 pt-3"
			>
				<Text as="p" className="m-0" role="label" tone="secondary">
					{unreadNoticeCountLabel(
						list.data.total - requests.length,
						list.data.partial,
					)}
				</Text>
				{/* It would also clear the notices a filter hides. */}
				<Button
					disabled={markAll.isPending || filtered}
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
					size="sm"
					variant="ghost"
				>
					{germanCopy("Mark all as read", "Alle als gelesen markieren")}
				</Button>
			</div>
			{views ? <div className="min-w-0 px-4 pt-2">{views}</div> : null}
			{groups.map((group) => {
				const { rows, agentFiles } = orderUnreadItems(group.items);
				return (
					<section
						aria-label={`${group.workspaceName}: ${unreadNoticeCountLabel(group.items.length)}`}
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
											<span className="truncate" title={unreadItemLabel(item)}>
												{unreadItemLabel(item)}
											</span>
											<span className="flex min-w-0 items-center gap-1.5 text-kumo-subtle type-tedix-label">
												<UnreadAskBadge item={item} />
												<span className="truncate">
													{unreadRowPreview({ item, count })}
												</span>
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
									<AgentFileChanges
										count={agentFiles.length}
										example={
											agentFiles[0]?.title
												? unreadItemLabel(agentFiles[0])
												: undefined
										}
									>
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
