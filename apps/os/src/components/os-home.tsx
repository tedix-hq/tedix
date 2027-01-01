import { germanCopy } from "@/shared/os-copy-de";
import { CreditsLowNotice } from "@/components/credits-low-notice";
import { useFirstStep } from "@/components/get-started";
import { isLocalAiUnavailable } from "@/lib/local-inference";
import {
	AppWindow,
	ChatCenteredText,
	MagnifyingGlass,
	SquaresFour,
	Tray,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useContext } from "react";
import { Alert, LoadError } from "@/components/kumo/alert";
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
import { HomeUpdates } from "@/components/home-updates";
import { NeedsYouCardContent } from "@/components/needs-you-card";
import { useNeedsYouList } from "@/components/use-needs-you-list";
import { fileType, workspaceLabel } from "@/components/outputs-labels";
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
	recentWorkspaceAppsQueryOptions,
	workspacePreferencesQueryOptions,
} from "@/lib/query-options/workspaces";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { HomeOutageContext } from "@/lib/home-outage";
import { isUnavailableRead } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useOsIdentity } from "@/lib/use-os-identity";
import { useOsLocale } from "@/lib/use-os-locale";
import { groupWorkspaceLibrary } from "@/lib/workspace-library";
import {
	unreadNoticeCountLabel,
	useUnreadNoticeCount,
} from "@/lib/workspace-unread";

const RECENT_LIMIT = 8;
const PER_KIND_LIMIT = 6;

type RecentItem = {
	id: string;
	label: string;
	icon: typeof SquaresFour;
	title: string;
	context?: string;
	at: string;
	href: string;
};

function greeting(now: Date): string {
	const hour = now.getHours();
	if (hour < 5) return germanCopy("Good evening", "Guten Abend");
	if (hour < 12) return germanCopy("Good morning", "Guten Morgen");
	if (hour < 18) return germanCopy("Good afternoon", "Guten Tag");
	return germanCopy("Good evening", "Guten Abend");
}

/** Workspaces you opened, chats you took part in, and files and apps that changed, newest first. */
function useRecentItems() {
	const outage = useContext(HomeOutageContext);
	const workspaces = useQuery(activeWorkspacesQueryOptions());
	const preferences = useQuery(workspacePreferencesQueryOptions());
	const chats = useQuery(
		osQuery.workspaceUnread.recentChats.queryOptions({
			input: { limit: PER_KIND_LIMIT },
			meta: LIVE_QUERY_META,
		}),
	);
	const files = useQuery(activeOutputLibraryQueryOptions());
	const apps = useQuery(recentWorkspaceAppsQueryOptions(PER_KIND_LIMIT));

	const recentWorkspaces = groupWorkspaceLibrary(
		workspaces.data?.items ?? [],
		preferences.data?.items ?? [],
		"",
	)
		.recent.slice(0, PER_KIND_LIMIT)
		.map(({ workspace, preference }): RecentItem => ({
			id: `workspace:${workspace.id}`,
			label: germanCopy("Workspace", "Arbeitsbereich"),
			icon: SquaresFour,
			title: workspace.name,
			at: preference?.lastOpenedAt ?? workspace.updatedAt,
			href: `/workspace/${workspace.id}`,
		}));
	// A snoozed chat stays out until it wakes.
	const recentChats = (chats.data?.chats ?? [])
		.filter((chat) => !isSnoozed(chat, Date.now()))
		.map((chat): RecentItem => ({
			id: `chat:${chat.workspaceId}:${chat.conversationId}`,
			label: "Chat",
			icon: ChatCenteredText,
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
		.map((item): RecentItem => ({
			...fileType(item),
			id: `file:${item.output.id}`,
			title: item.output.title,
			context: workspaceLabel(item),
			at: item.output.updatedAt,
			href: `/outputs/${item.output.id}`,
		}));

	const recentApps = (apps.data?.items ?? []).map((app): RecentItem => ({
		id: `app:${app.id}`,
		label: "App",
		icon: AppWindow,
		title: app.name,
		context: app.workspaceName,
		at: app.updatedAt,
		href: `/workspace/${app.workspaceId}?workpiece=gadget:${app.id}&pane=workpiece`,
	}));

	const items = [
		...recentWorkspaces,
		...recentChats,
		...recentFiles,
		...recentApps,
	]
		.sort((a, b) => b.at.localeCompare(a.at))
		.slice(0, RECENT_LIMIT);
	const sources = [workspaces, preferences, chats, files, apps];
	const failed = sources.filter((query) => query.isError && !query.data);
	const localFailures = outage
		? failed.filter((query) => !isUnavailableRead(query.error))
		: failed;
	return {
		items,
		// Partial results re-sorted the list while people were reading it.
		pending: sources.some((query) => query.isPending),
		failed: failed.length > 0,
		error: localFailures[0]?.error,
		showError: localFailures.length > 0,
		retrying: localFailures.some((query) => query.isFetching),
		retry: () => Promise.all(localFailures.map((query) => query.refetch())),
	};
}

function RecentCard() {
	const { items, pending, failed, error, showError, retrying, retry } =
		useRecentItems();
	return (
		<LayerCard>
			<LayerCardSecondary className="flex flex-wrap items-center justify-between gap-2">
				<Text as="h2" role="label" weight="semibold" tone="strong">
					{germanCopy("Recent", "Zuletzt geöffnet")}
				</Text>
				<Link href="/workspaces" variant="navigation">
					{germanCopy("All workspaces", "Alle Arbeitsbereiche")}
				</Link>
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				{showError ? (
					<LoadError
						title={germanCopy(
							"Couldn't load all recent activity",
							"Nicht alle letzten Aktivitäten konnten geladen werden",
						)}
						error={error}
						onRetry={retry}
						retrying={retrying}
					/>
				) : null}
				{pending ? (
					<div
						aria-busy="true"
						aria-label={germanCopy(
							"Loading recent activity",
							"Letzte Aktivitäten werden geladen",
						)}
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
							title={germanCopy(
								"No recent activity",
								"Keine letzten Aktivitäten",
							)}
							description={germanCopy(
								"Open a workspace to see it here.",
								"Öffne einen Arbeitsbereich, damit er hier erscheint.",
							)}
						/>
					)
				) : (
					<ul
						aria-label={germanCopy("Recent", "Zuletzt geöffnet")}
						className="m-0 grid list-none grid-cols-[minmax(0,1fr)] divide-y divide-kumo-hairline p-0"
					>
						{items.map((item) => {
							const Icon = item.icon;
							const title = sanitizeUntrustedText(item.title);
							return (
								<li key={item.id}>
									<Link
										className="flex w-full min-w-0 items-start gap-3 rounded-none px-4 py-2.5 max-[320px]:flex-wrap max-[320px]:gap-y-1"
										href={item.href}
										variant="collection"
									>
										<span className="flex h-lh shrink-0 items-center text-kumo-subtle type-tedix-control">
											<Icon aria-hidden size={16} />
										</span>
										<span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)]">
											<span className="text-kumo-default type-tedix-control max-sm:line-clamp-2 max-sm:wrap-anywhere sm:truncate">
												{title}
											</span>
											<span className="wrap-anywhere text-kumo-subtle type-tedix-caption">
												{item.context
													? `${item.label} · ${sanitizeUntrustedText(item.context)}`
													: item.label}
											</span>
										</span>
										<time
											className="shrink-0 text-kumo-subtle type-tedix-label max-[320px]:w-full"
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
						{germanCopy("Inbox", "Posteingang")}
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
			onClick={() => openPalette()}
			variant="outline"
		>
			<MagnifyingGlass aria-hidden size={18} />
			{germanCopy("Search", "Suchen")}
			<Kbd>{apple ? "⌘K" : "Ctrl+K"}</Kbd>
		</Button>
	);
}

/** `/`: search, what is running, recent work and what needs you. */
export function OsHome() {
	useOsLocale();
	const outage = useContext(HomeOutageContext);
	const needsYou = useNeedsYouList();
	const identity = useOsIdentity();
	const firstName = identity.name.trim().split(/\s+/)[0];
	const salutation = greeting(new Date());
	const openPalette = useOpenCommandPalette();
	const start = useFirstStep();
	// Chat is off: a first question cannot be asked, so Home does not push one.
	const askFirst = start && !start.untouched && !isLocalAiUnavailable();
	return (
		<PageShell
			title={firstName ? `${salutation}, ${firstName}` : salutation}
			description={
				start?.untouched
					? isLocalAiUnavailable()
						? germanCopy(
								"Create a workspace or connect an app.",
								"Erstelle einen Arbeitsbereich oder verbinde eine App.",
							)
						: germanCopy(
								"Ask your first question, create a workspace or connect an app.",
								"Stelle deine erste Frage, erstelle einen Arbeitsbereich oder verbinde eine App.",
							)
					: askFirst
						? germanCopy(
								"You have not asked Tedix anything yet. Start with a question.",
								"Du hast Tedix noch nichts gefragt. Beginne mit einer Frage.",
							)
						: germanCopy(
								"See what needs you and pick up where you left off.",
								"Sieh, was auf dich wartet, und mach dort weiter, wo du aufgehört hast.",
							)
			}
			actions={
				start?.untouched ? (
					<Button onClick={start.open}>
						{germanCopy("Get started", "Loslegen")}
					</Button>
				) : askFirst ? (
					<Button render={<OsRouterLink to="/chat" />}>
						{germanCopy("Ask your first question", "Erste Frage stellen")}
					</Button>
				) : openPalette ? (
					<HomeSearch openPalette={openPalette} />
				) : null
			}
		>
			{outage && (
				<Alert
					variant="warning"
					role="status"
					title={germanCopy(
						"Tedix is not answering right now",
						"Tedix antwortet gerade nicht",
					)}
					description={germanCopy(
						"Your saved work is safe. This page will load by itself when Tedix responds.",
						"Deine gespeicherten Daten sind sicher. Sobald Tedix antwortet, lädt diese Seite von selbst.",
					)}
					action={
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={outage.retrying}
							aria-busy={outage.retrying}
							onClick={() => void outage.retry()}
						>
							{outage.retrying
								? germanCopy("Trying again…", "Neuer Versuch …")
								: germanCopy("Try again", "Erneut versuchen")}
						</Button>
					}
				/>
			)}
			<HomePlanEndedNotice />
			<CreditsLowNotice />
			<HomeUpdates needsYou={needsYou} />
			<div className="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
				<div className="grid min-w-0 gap-4">
					<NeedsYouCardContent list={needsYou} limit={5} prioritize />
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
