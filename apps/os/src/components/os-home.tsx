import {
	ChatCenteredText,
	File,
	MagnifyingGlass,
	SquaresFour,
	Tray,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { ComponentType } from "react";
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
import {
	Page,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { NeedsYouCard } from "@/components/needs-you-card";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { useOpenCommandPalette } from "@/lib/os-command-palette-context";
import {
	activeOutputLibraryQueryOptions,
	activeWorkspacesQueryOptions,
	osQuery,
	workspacePreferencesQueryOptions,
} from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useOsIdentity } from "@/lib/use-os-identity";
import { groupWorkspaceLibrary } from "@/lib/workspace-library";
import { useUnreadTotal } from "@/lib/workspace-unread";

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
	const recentChats = (chats.data?.chats ?? []).map((chat): RecentItem => ({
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
	return {
		items,
		pending: items.length === 0 && sources.some((query) => query.isPending),
		failed: sources.every((query) => query.isError),
	};
}

function RecentCard() {
	const { items, pending, failed } = useRecentItems();
	return (
		<LayerCard>
			<LayerCardSecondary className="flex min-w-0 items-center justify-between gap-2">
				<Text as="h2" role="label" weight="semibold" tone="strong">
					Recent
				</Text>
				<Link href="/workspaces">All workspaces</Link>
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				{pending ? (
					<Text as="p" className="m-0 px-4 py-3" role="label" tone="secondary">
						Loading recent work…
					</Text>
				) : failed ? (
					<Text as="p" className="m-0 px-4 py-3" role="label" tone="error">
						Recent work could not be loaded.
					</Text>
				) : items.length === 0 ? (
					<Empty
						appearance="inline"
						className="px-4! py-4!"
						title="Nothing yet"
						description="Workspaces you open, chats you join and files you change show up here."
					/>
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
											<span className="truncate text-kumo-default type-tedix-control">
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
	const unread = useUnreadTotal();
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
					{unread > 0 ? (
						<Badge variant="info" className="tabular-nums">
							{unread > 99 ? "99+" : unread} unread
						</Badge>
					) : (
						<Text as="span" role="label" tone="secondary">
							All caught up
						</Text>
					)}
				</Link>
			</LayerCardPrimary>
		</LayerCard>
	);
}

function HomeSearch() {
	const openPalette = useOpenCommandPalette();
	if (!openPalette) return null;
	const apple =
		typeof navigator !== "undefined" &&
		/Mac|iPhone|iPad/.test(navigator.userAgent);
	return (
		<Button
			aria-keyshortcuts="Meta+K Control+K"
			className="!h-11 w-full justify-start gap-3 bg-kumo-base px-4 text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default"
			onClick={openPalette}
			variant="outline"
		>
			<MagnifyingGlass aria-hidden size={18} />
			<span className="min-w-0 flex-1 truncate text-start">
				Search workspaces, files, chats, people and pages
			</span>
			<Kbd className="max-sm:hidden">{apple ? "⌘K" : "Ctrl+K"}</Kbd>
		</Button>
	);
}

/** `/`: search, recent work and what needs you. */
export function OsHome() {
	const identity = useOsIdentity();
	const firstName = identity.name.trim().split(/\s+/)[0];
	return (
		<Page width="lg">
			<PageHeader>
				<PageHeading>
					<PageTitle>
						{firstName
							? `${greeting(new Date())}, ${firstName}`
							: greeting(new Date())}
					</PageTitle>
					<PageDescription>
						Find anything, pick up where you left off, and answer what is
						waiting on you.
					</PageDescription>
				</PageHeading>
			</PageHeader>
			<HomeSearch />
			<div className="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
				<RecentCard />
				<div className="grid min-w-0 gap-4">
					<NeedsYouCard limit={5} />
					<InboxSummary />
				</div>
			</div>
		</Page>
	);
}
