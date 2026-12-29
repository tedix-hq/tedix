import { CreditsLowNotice } from "@/components/credits-low-notice";
import { useFirstStep } from "@/components/get-started";
import {
	ChatCenteredText,
	File,
	MagnifyingGlass,
	SquaresFour,
	Tray,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { ComponentType } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { Kbd } from "@/components/kumo/kbd";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { PageShell } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { NeedsYouCard } from "@/components/needs-you-card";
import { HomePlanEndedNotice } from "@/components/plan-ended-notice";
import { RecentlyFinishedWork } from "@/components/recently-finished-work";
import { YourTasksCard } from "@/components/your-tasks-card";
import { RunningNowSummary } from "@/components/running-now-summary";
import { isSnoozed } from "@/lib/chat-state";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { useOpenCommandPalette } from "@/lib/os-command-palette-context";
import {
	activeOutputLibraryQueryOptions,
	activeWorkspacesQueryOptions,
	workspacePreferencesQueryOptions,
} from "@/lib/query-options/workspaces";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useOsIdentity } from "@/lib/use-os-identity";
import { groupWorkspaceLibrary } from "@/lib/workspace-library";
import {
	unreadNoticeCountLabel,
	useUnreadNoticeCount,
} from "@/lib/workspace-unread";

const RECENT_LIMIT = 8;
const PER_KIND_LIMIT = 6;

type RecentKind = "Workspace" | "Chat" | "File";

type RecentItem = {
	id: string;
	kind: RecentKind;
	title: string;
	context?: string;
	at: string;
	href: string;
};

const RECENT_ICONS: Record<
	RecentKind,
	ComponentType<{ size?: number; className?: string }>
> = {
	Workspace: SquaresFour,
	Chat: ChatCenteredText,
	File,
};

function greeting(now: Date): string {
	const hour = now.getHours();
	if (hour < 5) return "Good evening";
	if (hour < 12) return "Good morning";
	if (hour < 18) return "Good afternoon";
	return "Good evening";
}

/** Workspaces you opened, chats you took part in and files that changed, newest first. */
function useRecentItems() {
	const workspaces = useQuery(activeWorkspacesQueryOptions());
	const preferences = useQuery(workspacePreferencesQueryOptions());
	const chats = useQuery(
		osQuery.workspaceUnread.recentChats.queryOptions({
			input: { limit: PER_KIND_LIMIT },
			meta: LIVE_QUERY_META,
		}),
	);
	const files = useQuery(activeOutputLibraryQueryOptions());

	const recentWorkspaces = groupWorkspaceLibrary(
		workspaces.data?.items ?? [],
		preferences.data?.items ?? [],
		"",
	)
		.recent.slice(0, PER_KIND_LIMIT)
		.map(({ workspace, preference }): RecentItem => ({
			id: `workspace:${workspace.id}`,
			kind: "Workspace",
			title: workspace.name,
			at: preference?.lastOpenedAt ?? workspace.updatedAt,
			href: `/workspace/${workspace.id}`,
		}));
	// A snoozed chat stays out until it wakes.
	const recentChats = (chats.data?.chats ?? [])
		.filter((chat) => !isSnoozed(chat, Date.now()))
		.map((chat): RecentItem => ({
			id: `chat:${chat.workspaceId}:${chat.conversationId}`,
			kind: "Chat",
			title: chat.title || "Untitled chat",
			context: chat.workspaceName,
			at: chat.lastMessageAt,
			href: `/chat?conversation=${encodeURIComponent(
				tediChatConversationId(chat.workspaceId, chat.conversationId),
			)}`,
		}));
	const recentFiles = [...(files.data?.items ?? [])]
		.sort((a, b) => b.output.updatedAt.localeCompare(a.output.updatedAt))
		.slice(0, PER_KIND_LIMIT)
		.map(({ output, workspace }): RecentItem => ({
			id: `file:${output.id}`,
			kind: "File",
			title: output.title,
			context: workspace?.name,
			at: output.updatedAt,
			href: `/outputs/${output.id}`,
		}));

	const items = [...recentWorkspaces, ...recentChats, ...recentFiles]
		.sort((a, b) => b.at.localeCompare(a.at))
		.slice(0, RECENT_LIMIT);
	const sources = [workspaces, preferences, chats, files];
	const failed = sources.filter((query) => query.isError && !query.data);
	return {
		items,
		// Partial results re-sorted the list while people were reading it.
		pending: sources.some((query) => query.isPending),
		failed: failed.length > 0,
		error: failed[0]?.error,
		retrying: failed.some((query) => query.isFetching),
		retry: () => Promise.all(failed.map((query) => query.refetch())),
	};
}

function RecentCard() {
	const { items, pending, failed, error, retrying, retry } = useRecentItems();
	return (
		<LayerCard>
			<LayerCardSecondary className="flex min-w-0 items-center justify-between gap-2">
				<Text as="h2" role="label" weight="semibold" tone="strong">
					Recent
				</Text>
				<Link href="/workspaces" variant="navigation">
					All workspaces
				</Link>
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				{failed ? (
					<LoadError
						title="Couldn't load all recent activity"
						error={error}
						onRetry={retry}
						retrying={retrying}
					/>
				) : null}
				{pending ? (
					<div
						aria-busy="true"
						aria-label="Loading recent activity"
						className="px-4 py-3"
						role="status"
					>
						<ListSkeleton rows={RECENT_LIMIT} rowClassName="h-10" />
					</div>
				) : items.length === 0 ? (
					!failed && (
						<Empty
							appearance="inline"
							className="px-4! py-4!"
							title="No recent activity"
							description="Open a workspace to see it here."
						/>
					)
				) : (
					<ul
						aria-label="Recent"
						className="m-0 grid list-none grid-cols-[minmax(0,1fr)] divide-y divide-kumo-hairline p-0"
					>
						{items.map((item) => {
							const Icon = RECENT_ICONS[item.kind];
							const title = sanitizeUntrustedText(item.title);
							return (
								<li key={item.id}>
									<Link
										className="flex w-full min-w-0 items-center gap-3 rounded-none px-4 py-2.5"
										href={item.href}
										variant="collection"
									>
										<Icon
											aria-hidden
											className="shrink-0 text-kumo-subtle"
											size={16}
										/>
										<span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)]">
											<span className="text-kumo-default type-tedix-control max-sm:line-clamp-2 max-sm:wrap-anywhere sm:truncate">
												{title}
											</span>
											<span className="truncate text-kumo-subtle type-tedix-caption">
												{item.context
													? `${item.kind} · ${sanitizeUntrustedText(item.context)}`
													: item.kind}
											</span>
										</span>
										<time
											className="shrink-0 text-kumo-subtle type-tedix-label"
											dateTime={item.at}
											title={absoluteTime(item.at)}
										>
											{relativeTime(item.at)}
										</time>
									</Link>
								</li>
							);
						})}
					</ul>
				)}
			</LayerCardPrimary>
		</LayerCard>
	);
}

function InboxSummary() {
	const { count, partial } = useUnreadNoticeCount();
	if (count === 0 && !partial) return null;
	return (
		<LayerCard>
			<LayerCardPrimary className="p-0">
				<Link
					className="flex w-full min-w-0 items-center gap-3 rounded-none px-4 py-3"
					href="/inbox"
					variant="collection"
				>
					<Tray aria-hidden className="shrink-0 text-kumo-subtle" size={16} />
					<span className="min-w-0 flex-1 text-kumo-default type-tedix-control">
						Inbox
					</span>
					<Badge variant="info" className="tabular-nums">
						{unreadNoticeCountLabel(count, partial)}
					</Badge>
				</Link>
			</LayerCardPrimary>
		</LayerCard>
	);
}

function HomeSearch({ openPalette }: { openPalette: () => void }) {
	const apple =
		typeof navigator !== "undefined" &&
		/Mac|iPhone|iPad/.test(navigator.userAgent);
	return (
		<Button
			aria-keyshortcuts="Meta+K Control+K"
			className="max-md:hidden"
			onClick={openPalette}
			variant="outline"
		>
			<MagnifyingGlass aria-hidden size={18} />
			Search
			<Kbd>{apple ? "⌘K" : "Ctrl+K"}</Kbd>
		</Button>
	);
}

/** `/`: search, what is running, recent work and what needs you. */
export function OsHome() {
	const identity = useOsIdentity();
	const firstName = identity.name.trim().split(/\s+/)[0];
	const salutation = greeting(new Date());
	const openPalette = useOpenCommandPalette();
	const start = useFirstStep();
	return (
		<PageShell
			title={firstName ? `${salutation}, ${firstName}` : salutation}
			description={
				start?.untouched
					? "Ask your first question, create a workspace or connect an app."
					: start
						? "You have not asked Tedix anything yet. Start with a question."
						: "See what needs you and pick up where you left off."
			}
			actions={
				start?.untouched ? (
					<Button onClick={start.open}>Get started</Button>
				) : start ? (
					<Button render={<OsRouterLink to="/chat" />}>
						Ask your first question
					</Button>
				) : openPalette ? (
					<HomeSearch openPalette={openPalette} />
				) : null
			}
		>
			<HomePlanEndedNotice />
			<CreditsLowNotice />
			<div className="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
				<div className="grid min-w-0 gap-4">
					<NeedsYouCard limit={5} prioritize />
					<YourTasksCard />
					<RecentlyFinishedWork />
				</div>
				<div className="grid min-w-0 gap-4">
					<RunningNowSummary />
					<RecentCard />
					<InboxSummary />
				</div>
			</div>
		</PageShell>
	);
}
