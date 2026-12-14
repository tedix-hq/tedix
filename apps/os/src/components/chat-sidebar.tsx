import { SectionTitle } from "@/components/kumo/page";
import { WithTooltip } from "@/components/kumo/tooltip";
import { ChatMoveDialog } from "@/components/chat-move-dialog";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { EntityAvatar } from "@/shared/entity-avatar";
import {
	Archive,
	ArrowCounterClockwise,
	ArrowsLeftRight,
	CaretLeft,
	ChatCircle,
	Check,
	DotsThree,
	DownloadSimple,
	Info,
	Link as LinkIcon,
	PencilSimple,
	Plus,
	PushPin,
	PushPinSlash,
	Trash,
	X,
} from "@phosphor-icons/react";
import { homeConversationOrigin } from "@tedix/api-contract/schemas/kernel-runtime";
import type {
	HomeConversation,
	HomeMessage,
	ListHomeConversationsInput,
} from "@tedix/api-contract/schemas/kernel-runtime";
import type { WorkspaceChatAction } from "@tedix/api-contract/schemas/workspace-chat-actions";
import type { QueryClient } from "@tanstack/react-query";
import {
	useQuery,
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import * as z from "zod";
import {
	type ConversationAction,
	type ConversationListRow,
	ConversationListView,
} from "@/components/conversation-list";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";
import { Input } from "@/components/kumo/input";
import { SidebarLoading } from "@/components/kumo/sidebar";
import { osApi } from "@/lib/api";
import {
	conversationMarkdownFilename,
	conversationToMarkdown,
	downloadMarkdownFile,
} from "@/lib/conversation-markdown";
import { errorMessage } from "@/lib/orpc-error";
import { pollingBackoff } from "@/lib/polling-backoff";
import {
	parseTediChatConversationId,
	tediChatConversationId,
	type TediChatListRow,
} from "@/lib/chat-tedi-conversations";
import { activeWorkspacesQueryOptions } from "@/lib/query-options/workspaces";
import {
	homeConversationsQueryKey,
	workspaceChatSearchKey,
} from "@/lib/query-options/home";
import { osQuery } from "@/lib/os-query-options";
import { removeRecentWorkspaceChat } from "@/lib/recent-workspace-chats-cache";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Query key shared by every conversations read + mutation invalidation. */
export const CHAT_CONVERSATIONS_QUERY_KEY = homeConversationsQueryKey();

/** The org's durable operator thread — implicit, undeletable (contract §6). */
export const MAIN_HOME_CONVERSATION_ID = "home:main";

const CONVERSATION_TITLE_FALLBACK = "New conversation";

async function changeWorkspaceChat(
	address: { workspaceId: string; conversationId: string },
	action: WorkspaceChatAction,
): Promise<void> {
	const response = await fetch(`/workspace/${address.workspaceId}/chat`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ ...action, conversationId: address.conversationId }),
	});
	if (response.status !== 204) {
		throw new Error(
			response.status === 409
				? await response.text()
				: response.status === 403
					? "You don't have permission to change this conversation."
					: "The workspace could not change this conversation. Try again.",
		);
	}
}

/**
 * Untitled conversations surface their own id as `title` (contract:
 * `title === id` is the "no title" signal), so both a missing title and the
 * id-echo fall back to the placeholder.
 */
export function conversationTitle(conversation: HomeConversation): string {
	const title = conversation.title?.trim();
	if (!title || title === conversation.id) return CONVERSATION_TITLE_FALLBACK;
	return title;
}

function isPinned(conversation: HomeConversation): boolean {
	return typeof conversation.pinnedAt === "string";
}

/** Most recent activity instant, used for ordering and the row timestamp. */
function conversationActivityAt(conversation: HomeConversation): string {
	return (
		conversation.updatedAt ??
		conversation.lastMessageAt ??
		conversation.createdAt
	);
}

/**
 * Which overflow actions a conversation offers. `home:main` cannot be deleted
 * (the API refuses with BAD_REQUEST), so its menu hides Delete entirely.
 */
function conversationMenuActions(conversation: HomeConversation): {
	rename: true;
	pin: "pin" | "unpin";
	archive: "archive" | "restore" | null;
	delete: boolean;
} {
	return {
		rename: true,
		pin: isPinned(conversation) ? "unpin" : "pin",
		archive:
			conversation.id === MAIN_HOME_CONVERSATION_ID
				? null
				: conversation.status === "archived"
					? "restore"
					: "archive",
		delete: conversation.id !== MAIN_HOME_CONVERSATION_ID,
	};
}

/** Reads every loaded-or-stored message page, then downloads a Markdown file. */
export async function downloadConversationMarkdown(
	conversationId: string,
	title: string,
) {
	const messages: HomeMessage[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < 40; page++) {
		const result = await osApi.kernelRuntime.readMessages({
			conversationId,
			limit: 500,
			cursor,
		});
		messages.push(...result.messages);
		if (!result.nextCursor) break;
		cursor = result.nextCursor;
	}
	downloadMarkdownFile(
		conversationMarkdownFilename(title),
		conversationToMarkdown(title, messages),
	);
}

// ---------------------------------------------------------------------------
// Optimistic patching (pure, exported for tests)
// ---------------------------------------------------------------------------

/**
 * The paged shape `useInfiniteQuery` holds for this key. Declared locally and
 * narrowly: the patch only ever rewrites conversation rows, so it must not
 * depend on (or accidentally rebuild) the cursor plumbing around them.
 */
type ConversationPages = {
	pages: Array<{
		conversations: HomeConversation[];
		nextCursor?: string | null;
	}>;
	pageParams: unknown[];
};

/**
 * Rewrite ONE conversation across every loaded page.
 *
 * Returns the SAME reference when the id is not loaded, which is what makes the
 * optimistic write a no-op rather than a fabricated row: a conversation the
 * cache has never seen cannot be synthesized here (the row carries timestamps,
 * origin and metadata this call site does not have), so the mutation falls back
 * to the invalidate it already did.
 */
function patchConversationPages(
	data: ConversationPages | undefined,
	conversationId: string,
	patch: (conversation: HomeConversation) => HomeConversation,
): ConversationPages | undefined {
	if (data === undefined) return data;
	let changed = false;
	const pages = data.pages.map((page) => {
		const index = page.conversations.findIndex(
			(conversation) => conversation.id === conversationId,
		);
		if (index < 0) return page;
		changed = true;
		const conversations = page.conversations.map((conversation, at) =>
			at === index ? patch(conversation) : conversation,
		);
		return { ...page, conversations };
	});
	return changed ? { ...data, pages } : data;
}

/**
 * Optimistic pin/unpin. `pinnedAt` is the contract's pinned marker (`isPinned`
 * tests for a string), so unpinning writes null rather than deleting the key —
 * an absent field and an explicit null must read identically here and in the
 * server's echo.
 */
function pinnedConversationPatch(
	pinned: boolean,
	at: string,
): (conversation: HomeConversation) => HomeConversation {
	return (conversation) => ({ ...conversation, pinnedAt: pinned ? at : null });
}

/** What `onMutate` hands `onError` so a rejection can be undone exactly. */
type OptimisticConversationContext = {
	previous: ConversationPages | undefined;
	queryKey: ReturnType<typeof homeConversationsQueryKey>;
};

/**
 * Apply a reversible conversation edit locally, returning the snapshot that
 * undoes it.
 *
 * Cancelling first is load-bearing: an in-flight list refetch would land AFTER
 * the local write and overwrite it with the pre-mutation server state, so the
 * optimistic value would flicker away while the mutation was still succeeding.
 */
async function beginOptimisticConversationPatch(
	queryClient: QueryClient,
	conversationId: string,
	patch: (conversation: HomeConversation) => HomeConversation,
	workspaceId?: string,
	includeArchived = false,
	search?: string,
	excludeAutomated = false,
): Promise<OptimisticConversationContext> {
	const queryKey = homeConversationsQueryKey(
		workspaceId,
		includeArchived,
		search,
		excludeAutomated,
	);
	await queryClient.cancelQueries({ queryKey });
	const previous = queryClient.getQueryData<ConversationPages>(queryKey);
	queryClient.setQueryData<ConversationPages>(queryKey, (current) =>
		patchConversationPages(current, conversationId, patch),
	);
	return { previous, queryKey };
}

/**
 * Undo by SNAPSHOT restore, not by inverse patch: an inverse would silently
 * drop any concurrent write that landed between `onMutate` and `onError`.
 */
function rollbackOptimisticConversationPatch(
	queryClient: QueryClient,
	context: OptimisticConversationContext,
): void {
	if (context.previous === undefined) return;
	queryClient.setQueryData(context.queryKey, context.previous);
}

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------
const CONVERSATIONS_PAGE_LIMIT = 50;
function conversationListInput({
	workspaceId,
	includeArchived = false,
	search,
	pageParam,
	excludeAutomated = false,
}: {
	workspaceId?: string;
	includeArchived?: boolean;
	search?: string;
	pageParam?: string;
	excludeAutomated?: boolean;
}): ListHomeConversationsInput {
	return {
		limit: CONVERSATIONS_PAGE_LIMIT,
		...(pageParam ? { cursor: pageParam } : {}),
		workspaceId,
		includeArchived,
		...(excludeAutomated ? { excludeAutomated } : {}),
		search: search?.trim() || undefined,
	};
}
/**
 * One cache contract for every conversation-list reader. TanStack Query does
 * not permit a finite query and an infinite query to share a key: the former
 * stores one page while the latter reads `{ pages, pageParams }`. Keeping the
 * options together makes the workspace header -> list transition cache-safe.
 */
export function conversationListQueryOptions(
	workspaceId?: string,
	includeArchived = false,
	search?: string,
	excludeAutomated = false,
) {
	const normalizedSearch = search?.trim() || undefined;
	return {
		queryKey: homeConversationsQueryKey(
			workspaceId,
			includeArchived,
			normalizedSearch,
			excludeAutomated,
		),
		queryFn: ({ pageParam }: { pageParam: string | undefined }) =>
			osApi.kernelRuntime.listConversations(
				conversationListInput({
					pageParam,
					workspaceId,
					includeArchived,
					search: normalizedSearch,
					excludeAutomated,
				}),
			),
		initialPageParam: undefined as string | undefined,
		// The Cap'n stream covers the FOLLOWED conversation's run-free markers;
		// edits to every other row still arrive only through the canonical read.
		refetchInterval: (query: Parameters<typeof pollingBackoff>[0]) =>
			pollingBackoff(query, 15_000, 120_000),
		refetchIntervalInBackground: false,
		// The composite keyset cursor is opaque to the UI; pass it back verbatim.
		getNextPageParam: (lastPage: { nextCursor?: string | null }) =>
			lastPage.nextCursor ?? undefined,
	};
}
export function ChatSidebar({
	activeConversationId,
	onSelect,
	workspaceId,
	extraConversations,
	personalWorkspace,
}: {
	/** Where new chats run; a search also finds its replies by their words. */
	personalWorkspace?: { id: string; organizationId: string };
	/** `null` means the synthetic "new conversation" state (no thread yet). */
	activeConversationId: string | null;
	onSelect: (conversationId: string | null) => void;
	/** When present, list only conversations durably associated with this Workspace. */
	workspaceId?: string;
	/**
	 * Conversations kept in the private workspace, listed with
	 * the Home ones by recency, plus recent chats from other workspaces.
	 */
	extraConversations?: readonly TediChatListRow[];
}) {
	const queryClient = useQueryClient();
	const workspaces = useQuery({
		...activeWorkspacesQueryOptions(),
		enabled: false,
	});
	const [deleteTarget, setDeleteTarget] = useState<HomeConversation | null>(
		null,
	);
	const [moveTarget, setMoveTarget] = useState<{
		workspaceId: string;
		conversationId: string;
		open: boolean;
	} | null>(null);
	const [showArchived, setShowArchived] = useState(false);
	// Chats an automation started (checks, lanes, MCP callers) stay out of the
	// list until asked for; the open one always stays.
	const [showAutomated, setShowAutomated] = useState(false);
	const [search, setSearch] = useState("");
	const [debouncedSearch, setDebouncedSearch] = useState("");
	const normalizedSearch = debouncedSearch.trim() || undefined;
	useEffect(() => {
		const timeout = window.setTimeout(() => setDebouncedSearch(search), 250);
		return () => window.clearTimeout(timeout);
	}, [search]);
	const conversations = useInfiniteQuery(
		conversationListQueryOptions(
			workspaceId,
			showArchived,
			normalizedSearch,
			!showAutomated,
		),
	);
	// Keep the open automated chat visible using the Show automated chats cache.
	const needsActiveAutomated =
		!showAutomated &&
		activeConversationId !== null &&
		!parseTediChatConversationId(activeConversationId) &&
		conversations.isSuccess &&
		!conversations.data.pages.some((page) =>
			page.conversations?.some((row) => row.id === activeConversationId),
		);
	const allConversations = useInfiniteQuery({
		...conversationListQueryOptions(
			workspaceId,
			showArchived,
			normalizedSearch,
		),
		enabled: needsActiveAutomated,
	});
	const activeAutomated = needsActiveAutomated
		? allConversations.data?.pages
				.flatMap((page) => page.conversations ?? [])
				.find(
					(row) =>
						row.id === activeConversationId &&
						homeConversationOrigin(row) === "agent",
				)
		: undefined;
	const messageSearch = useQuery({
		queryKey: workspaceChatSearchKey(
			personalWorkspace?.organizationId,
			personalWorkspace?.id,
			normalizedSearch,
		),
		enabled: Boolean(personalWorkspace && normalizedSearch),
		queryFn: async ({ signal }) => {
			const response = await fetch(
				`/workspace/${personalWorkspace!.id}/chat?search=${encodeURIComponent(normalizedSearch!)}`,
				{ signal, credentials: "include" },
			);
			if (!response.ok) throw new Error("Could not search workspace messages.");
			return z
				.array(
					z.object({
						id: z.string(),
						title: z.string().nullable(),
						updatedAt: z.string(),
						pinnedAt: z.string().nullish(),
						match: z.string().optional(),
					}),
				)
				.parse(await response.json());
		},
	});
	const merged = useMemo(() => {
		const byId = new Map<string, HomeConversation>();
		for (const page of conversations.data?.pages ?? []) {
			for (const conversation of page.conversations) {
				byId.set(conversation.id, conversation);
			}
		}
		if (activeAutomated) byId.set(activeAutomated.id, activeAutomated);
		const extras = new Map<string, TediChatListRow>();
		const query = normalizedSearch?.toLowerCase();
		for (const conversation of extraConversations ?? []) {
			if (
				query &&
				!conversationTitle(conversation).toLowerCase().includes(query)
			)
				continue;
			extras.set(conversation.id, conversation);
			byId.set(conversation.id, conversation);
		}
		for (const hit of messageSearch.data ?? []) {
			if (!personalWorkspace || !hit.match) continue;
			const id = tediChatConversationId(personalWorkspace.id, hit.id);
			const row = extraConversations?.find((c) => c.id === id);
			if (row?.status === "archived") continue;
			const found: TediChatListRow = {
				...row,
				id,
				title: row?.title ?? hit.title,
				pinnedAt: row ? row.pinnedAt : hit.pinnedAt,
				organizationId: personalWorkspace.organizationId,
				status: "active",
				createdAt: hit.updatedAt,
				updatedAt: hit.updatedAt,
				match: hit.match,
				tedi: row?.tedi ?? { id: null, name: "Workspace agent", avatar: null },
			};
			extras.set(id, found);
			byId.set(id, found);
		}
		return { rows: [...byId.values()], extras };
	}, [
		conversations.data,
		activeAutomated,
		extraConversations,
		normalizedSearch,
		messageSearch.data,
		personalWorkspace,
	]);
	const invalidate = (conversationId: string) => {
		const address = parseTediChatConversationId(conversationId);
		return address
			? Promise.all([
					queryClient.invalidateQueries({
						queryKey: workspaceChatSearchKey(
							personalWorkspace?.organizationId,
							address.workspaceId,
						),
					}),
					queryClient.invalidateQueries({
						queryKey: osQuery.workspaceUnread.recentChats.key(),
					}),
				])
			: Promise.all([
					queryClient.invalidateQueries({
						queryKey: homeConversationsQueryKey(workspaceId, false),
					}),
					queryClient.invalidateQueries({
						queryKey: homeConversationsQueryKey(workspaceId, true),
					}),
				]);
	};
	const changeConversation = async (
		action: WorkspaceChatAction,
		changeHome: () => Promise<unknown>,
	) => {
		const address = parseTediChatConversationId(action.conversationId);
		if (address) await changeWorkspaceChat(address, action);
		else await changeHome();
	};
	/**
	 * The ONE optimistic write in this app, and it is scoped deliberately.
	 *
	 * Rename and pin are the only mutations here that are REVERSIBLE and
	 * IDEMPOTENT: both are event-sourced display overlays (a title, a pinned
	 * marker) whose inverse call restores the previous state exactly, and
	 * neither dispatches a run, spends budget, resolves an approval, publishes
	 * anything, or deletes anything. The canonical list refetch confirms them.
	 *
	 * Delete stays authoritative-only right below: it is destructive, and a row
	 * that vanishes before the server agreed is a lie the operator acts on.
	 *
	 * Rollback is a SNAPSHOT restore, not an inverse patch: an inverse would
	 * lose a concurrent write that landed between `onMutate` and `onError`.
	 */
	const beginOptimistic = (
		conversationId: string,
		patch: (conversation: HomeConversation) => HomeConversation,
	) =>
		parseTediChatConversationId(conversationId)
			? undefined
			: beginOptimisticConversationPatch(
					queryClient,
					conversationId,
					patch,
					workspaceId,
					showArchived,
					normalizedSearch,
					!showAutomated && conversationId !== activeAutomated?.id,
				);
	const rollbackOptimistic = (context: OptimisticConversationContext) =>
		rollbackOptimisticConversationPatch(queryClient, context);
	const afterChange = (
		_output: unknown,
		_error: unknown,
		{ conversationId }: { conversationId: string },
	) => invalidate(conversationId);
	const rename = useMutation({
		mutationFn: (input: { conversationId: string; title: string }) =>
			changeConversation({ type: "rename", ...input }, () =>
				osApi.kernelRuntime.renameConversation(input),
			),
		onMutate: (input) =>
			beginOptimistic(input.conversationId, (conversation) => ({
				...conversation,
				title: input.title,
			})),
		onError: (_error, _input, context) => {
			if (context) rollbackOptimistic(context);
		},
		// The server's echo is synthetic, so the refetch — not the response — is
		// what confirms the optimistic value.
		onSettled: afterChange,
	});
	const pin = useMutation({
		mutationFn: (input: { conversationId: string; pinned: boolean }) =>
			changeConversation({ type: "pin", ...input }, () =>
				osApi.kernelRuntime.pinConversation(input),
			),
		onMutate: (input) =>
			beginOptimistic(
				input.conversationId,
				pinnedConversationPatch(input.pinned, new Date().toISOString()),
			),
		onError: (_error, _input, context) => {
			if (context) rollbackOptimistic(context);
		},
		onSettled: afterChange,
	});
	const remove = useMutation({
		mutationFn: (input: { conversationId: string }) =>
			changeConversation({ type: "delete", ...input }, () =>
				osApi.kernelRuntime.deleteConversation(input),
			),
		onSuccess: (_output, variables) => {
			setDeleteTarget(null);
			if (variables.conversationId === activeConversationId) onSelect(null);
			const address = parseTediChatConversationId(variables.conversationId);
			if (address)
				removeRecentWorkspaceChat(
					queryClient,
					address.workspaceId,
					address.conversationId,
				);
		},
		onSettled: (output, error, variables) =>
			parseTediChatConversationId(variables.conversationId) && !error
				? undefined
				: afterChange(output, error, variables),
	});
	const archive = useMutation({
		mutationFn: (input: { conversationId: string; archived: boolean }) =>
			changeConversation({ type: "archive", ...input }, () =>
				osApi.kernelRuntime.archiveConversation(input),
			),
		onSuccess: (_output, variables) => {
			if (
				variables.archived &&
				variables.conversationId === activeConversationId
			) {
				onSelect(null);
			}
		},
		onSettled: afterChange,
	});
	const menuActions = (
		conversation: HomeConversation,
	): ConversationAction[] => {
		const actions = conversationMenuActions(conversation);
		const address = parseTediChatConversationId(conversation.id);
		return [
			...(actions.archive
				? [
						{
							label: actions.archive === "archive" ? "Archive" : "Restore",
							icon:
								actions.archive === "archive" ? (
									<Archive size={14} />
								) : (
									<ArrowCounterClockwise size={14} />
								),
							onSelect: () =>
								archive.mutate({
									conversationId: conversation.id,
									archived: actions.archive === "archive",
								}),
						},
					]
				: []),
			{
				label: "Copy link",
				icon: <LinkIcon size={14} />,
				onSelect: () => {
					const url = new URL("/chat", window.location.origin);
					url.searchParams.set("conversation", conversation.id);
					void copyText(url.toString()).then((ok) =>
						ok
							? toast.message("Link copied")
							: toast.error("Could not copy the link"),
					);
				},
			},
			...(address
				? []
				: [
						{
							label: "Download as Markdown",
							icon: <DownloadSimple size={14} />,
							onSelect: () =>
								void downloadConversationMarkdown(
									conversation.id,
									conversationTitle(conversation),
								).catch(() => undefined),
						},
					]),
			{
				label: actions.pin === "pin" ? "Pin" : "Unpin",
				icon:
					actions.pin === "pin" ? (
						<PushPin size={14} />
					) : (
						<PushPinSlash size={14} />
					),
				onSelect: () =>
					pin.mutate({
						conversationId: conversation.id,
						pinned: actions.pin === "pin",
					}),
			},
			...(address
				? [
						{
							label: "Move to…",
							icon: <ArrowsLeftRight size={14} />,
							disabled: merged.extras.get(conversation.id)?.running,
							onSelect: () => setMoveTarget({ ...address, open: true }),
						},
					]
				: []),
			...(actions.delete
				? [
						{
							label: "Delete",
							icon: <Trash size={14} />,
							destructive: true,
							disabled: merged.extras.get(conversation.id)?.running,
							onSelect: () => setDeleteTarget(conversation),
						},
					]
				: []),
		];
	};
	const isAutomated = (conversation: HomeConversation) =>
		homeConversationOrigin(conversation) === "agent";
	const visibleRows = merged.rows.filter(
		(conversation) =>
			(showArchived || conversation.status !== "archived") &&
			(showAutomated ||
				!isAutomated(conversation) ||
				conversation.id === activeConversationId),
	);
	const rows = visibleRows.map((conversation): ConversationListRow => {
		const extra = merged.extras.get(conversation.id);
		const workspace = workspaces.data?.items.find(
			(item) => item.id === conversation.workspaceId,
		);
		const privateWorkspace = workspace?.visibility === "private";
		return {
			id: conversation.id,
			title: conversationTitle(conversation),
			at: conversationActivityAt(conversation),
			pinned: isPinned(conversation),
			archived: conversation.status === "archived",
			leading:
				workspace && !extra?.tedi.id ? (
					<EntityAvatar
						id={workspace.id}
						name={workspace.name}
						role={privateWorkspace ? "private" : undefined}
						alt={
							privateWorkspace
								? `${workspace.name} (private workspace, only you)`
								: undefined
						}
						image={workspace.iconUrl}
						imageFit="contain"
						kind="workspace"
						className="size-5 shrink-0 rounded-md"
					/>
				) : extra?.tedi.id ? (
					<EntityAvatar
						id={extra.tedi.id}
						name={extra.tedi.name}
						image={extra.tedi.avatar}
						kind="tedi"
						className="size-5 shrink-0"
					/>
				) : (
					<ChatCircle
						aria-hidden
						className="size-5 shrink-0 text-kumo-subtle"
					/>
				),
			answeredBy: extra?.tedi.id ? extra.tedi.name : null,
			automated: isAutomated(conversation),
			match: conversation.match,
			working: extra?.running === true,
			needsYou: (extra?.pendingApprovals ?? 0) > 0,
			pending:
				(pin.isPending && pin.variables?.conversationId === conversation.id) ||
				(rename.isPending &&
					rename.variables?.conversationId === conversation.id),
			actions: menuActions(conversation),
		};
	});

	return (
		<ConversationListView
			activeId={activeConversationId}
			maxTitleLength={200}
			onQueryChange={setSearch}
			onRename={(conversationId, title) =>
				rename.mutate({ conversationId, title })
			}
			onSelect={onSelect}
			placeholder={
				conversations.isPending || messageSearch.isFetching ? (
					<SidebarLoading label="Loading conversations" />
				) : undefined
			}
			query={search}
			rows={rows}
			searching={
				search !== debouncedSearch ||
				(conversations.isFetching && !conversations.isFetchingNextPage)
			}
			toolbar={
				<div className="flex items-center justify-between gap-2">
					<SectionTitle className="m-0 min-w-0 truncate">
						Conversations
					</SectionTitle>
					{/* Conversations have no create verb — a thread exists once its first
					    message is enqueued, so New is a synthetic unselected state. */}
					<div className="flex shrink-0 items-center gap-2">
						<DropdownMenu>
							<WithTooltip label="Conversation list options">
								<DropdownMenuTrigger
									render={
										<Button
											size="icon-sm"
											variant="ghost"
											aria-label="Conversation list options"
											icon={<DotsThree size={16} />}
										/>
									}
								/>
							</WithTooltip>
							<DropdownMenuContent>
								<DropdownMenuItem
									onClick={() => setShowArchived((value) => !value)}
								>
									{showArchived ? "Hide archived" : "Show archived"}
								</DropdownMenuItem>
								<DropdownMenuItem
									onClick={() => setShowAutomated((value) => !value)}
								>
									{showAutomated
										? "Hide automated chats"
										: "Show automated chats"}
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
						<Button
							size="sm"
							variant="ghost"
							icon={<Plus size={14} />}
							onClick={() => onSelect(null)}
						>
							New
						</Button>
					</div>
				</div>
			}
			footer={
				<>
					{messageSearch.isError && (
						<LoadError
							title="Messages could not be searched"
							error={messageSearch.error}
							onRetry={() => void messageSearch.refetch()}
							retrying={messageSearch.isFetching}
						/>
					)}
					{conversations.isError && (
						<LoadError
							title="Conversations are unavailable"
							error={conversations.error}
							onRetry={() => {
								void conversations.refetch();
							}}
							retrying={conversations.isFetching}
						/>
					)}
					{conversations.hasNextPage && (
						<Button
							size="sm"
							variant="ghost"
							className="w-fit text-kumo-subtle"
							loading={conversations.isFetchingNextPage}
							onClick={() => conversations.fetchNextPage()}
						>
							{normalizedSearch
								? "Search older conversations"
								: "Show older conversations"}
						</Button>
					)}
					{pin.isError && (
						<div role="alert">
							<Text role="label" tone="error">
								{errorMessage(pin.error, "Could not update the pin.")}
							</Text>
						</div>
					)}
					{rename.isError && (
						<div role="alert">
							<Text role="label" tone="error">
								{errorMessage(
									rename.error,
									"Could not rename the conversation.",
								)}
							</Text>
						</div>
					)}
					{archive.isError && (
						<div role="alert">
							<Text role="label" tone="error">
								{errorMessage(
									archive.error,
									archive.variables?.archived
										? "Could not archive the conversation."
										: "Could not restore the conversation.",
								)}
							</Text>
						</div>
					)}
					{moveTarget && (
						<ChatMoveDialog
							{...moveTarget}
							onClose={() => setMoveTarget({ ...moveTarget, open: false })}
						/>
					)}
					<ConfirmDialog
						open={deleteTarget !== null}
						onOpenChange={(open) => {
							if (!open) {
								setDeleteTarget(null);
								remove.reset();
							}
						}}
						title="Delete conversation"
						description={
							deleteTarget
								? `“${conversationTitle(deleteTarget)}” and its messages are permanently deleted. ${parseTediChatConversationId(deleteTarget.id) ? "Files saved in the workspace stay there." : "Anything still working is stopped first. Accepted Work stays on the board."} You can’t undo this.`
								: null
						}
						confirmLabel="Delete"
						pendingLabel="Deleting…"
						destructive
						isPending={remove.isPending}
						onConfirm={() => {
							if (deleteTarget)
								remove.mutate({ conversationId: deleteTarget.id });
						}}
					>
						{/* Delete remains authoritative: keep the row until the server confirms. */}
						{remove.isPending && (
							<Text
								as="p"
								className="m-0"
								role="label"
								tone="secondary"
								aria-live="polite"
								data-slot="delete-pending"
							>
								Waiting for the server to confirm the delete…
							</Text>
						)}
						{remove.isError && (
							<div role="alert">
								<Text role="label" tone="error">
									{errorMessage(
										remove.error,
										"Could not delete the conversation.",
									)}
								</Text>
							</div>
						)}
					</ConfirmDialog>
				</>
			}
		/>
	);
}

/**
 * The selected-conversation sub-header, modeled directly on the Cloudflare
 * Workshop chat: a back chevron to the conversation list, the title inline-
 * editable behind a pencil, and a delete control with confirmation
 * (`ChatInterface.tsx`, "Chat sub-header"). Rename is optimistic like the
 * list's own rename; delete is the same permanent-delete contract the list menu performs.
 * With `onToggleDetails`, an info icon opens the thread's "Chat details" panel.
 */
export function ChatConversationHeader({
	conversationId,
	workspaceId,
	onBack,
	onDeleted,
	backClassName,
	detailsOpen = false,
	onToggleDetails,
}: {
	conversationId: string | null;
	workspaceId?: string;
	onBack: () => void;
	onDeleted: () => void;
	/** Hides Back where the conversation list is already on screen. */
	backClassName?: string;
	detailsOpen?: boolean;
	onToggleDetails?: () => void;
}) {
	const queryClient = useQueryClient();
	const [editing, setEditing] = useState(false);
	const [titleInput, setTitleInput] = useState("");
	const [confirmingDelete, setConfirmingDelete] = useState(false);

	// The list query is the title's source of truth, so a rename made from the
	// list is reflected here without a second fetch.
	const conversations = useInfiniteQuery({
		...conversationListQueryOptions(workspaceId, false),
		enabled: conversationId !== null,
	});
	// `?? []`, not a deeper optional chain: the fixtures lane answers this
	// endpoint with a stub that has no `conversations` at all, and the header
	// crashed the whole route boundary on `.find` of undefined.
	const conversation =
		conversationId === null
			? null
			: (conversations.data?.pages
					.flatMap((page) => page.conversations ?? [])
					.find(
						(candidate: HomeConversation) => candidate.id === conversationId,
					) ?? null);
	const title = conversation
		? conversationTitle(conversation)
		: CONVERSATION_TITLE_FALLBACK;

	const invalidate = () =>
		queryClient.invalidateQueries({ queryKey: CHAT_CONVERSATIONS_QUERY_KEY });

	const rename = useMutation({
		mutationFn: (input: { conversationId: string; title: string }) =>
			osApi.kernelRuntime.renameConversation(input),
		onSuccess: () => setEditing(false),
		onSettled: invalidate,
	});
	const remove = useMutation({
		mutationFn: (input: { conversationId: string }) =>
			osApi.kernelRuntime.deleteConversation(input),
		onSuccess: () => {
			setConfirmingDelete(false);
			onDeleted();
		},
		onSettled: invalidate,
	});

	const saveTitle = () => {
		const next = titleInput.trim();
		if (!conversationId || !next || next === title) {
			setEditing(false);
			return;
		}
		rename.mutate({ conversationId, title: next });
	};

	return (
		<div className="canvas-chat-conversation-header flex min-w-0 flex-1 items-center gap-1">
			<WithTooltip label="Back to conversations">
				<Button
					aria-label="Back to conversations"
					className={backClassName}
					onClick={onBack}
					size="icon-sm"
					variant="ghost"
				>
					<CaretLeft size={14} />
				</Button>
			</WithTooltip>
			{editing ? (
				<div className="flex min-w-0 flex-1 flex-col">
					<div className="flex items-center gap-1">
						<Input
							aria-label="Conversation title"
							autoFocus
							className="min-w-0 flex-1"
							size="sm"
							maxLength={200}
							onChange={(event) => setTitleInput(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Enter") saveTitle();
								if (event.key === "Escape") setEditing(false);
							}}
							placeholder={CONVERSATION_TITLE_FALLBACK}
							value={titleInput}
						/>
						<Button
							aria-label="Save conversation title"
							disabled={!titleInput.trim() || rename.isPending}
							onClick={saveTitle}
							size="icon-sm"
							variant="ghost"
						>
							<Check size={13} />
						</Button>
						<Button
							aria-label="Cancel title edit"
							onClick={() => setEditing(false)}
							size="icon-sm"
							variant="ghost"
						>
							<X size={13} />
						</Button>
					</div>
					{rename.isError && (
						<Text role="label" tone="error">
							Could not rename. Try again.
						</Text>
					)}
				</div>
			) : (
				<>
					<Text
						as="strong"
						role="control"
						weight="medium"
						truncate
						className="flex-1"
					>
						{title}
					</Text>
					{conversationId === null ? null : (
						<Button
							aria-label="Rename conversation"
							onClick={() => {
								setTitleInput(
									title === CONVERSATION_TITLE_FALLBACK ? "" : title,
								);
								setEditing(true);
							}}
							size="icon-sm"
							variant="ghost"
						>
							<PencilSimple size={14} />
						</Button>
					)}
				</>
			)}
			{conversationId === null || !onToggleDetails ? null : (
				<WithTooltip label="Chat details">
					<Button
						aria-label="Chat details"
						aria-expanded={detailsOpen}
						// ChatThread's details panel.
						aria-controls="chat-details-panel"
						onClick={onToggleDetails}
						size="icon-sm"
						variant="ghost"
					>
						<Info size={14} />
					</Button>
				</WithTooltip>
			)}
			{conversationId === null ? null : (
				<WithTooltip label="Download as Markdown">
					<Button
						aria-label="Download as Markdown"
						onClick={() =>
							void downloadConversationMarkdown(conversationId, title).catch(
								() => undefined,
							)
						}
						size="icon-sm"
						variant="ghost"
					>
						<DownloadSimple size={14} />
					</Button>
				</WithTooltip>
			)}
			{/* A thread that does not exist yet has nothing to rename or delete. */}
			{conversationId === null ? null : (
				<Button
					aria-label="Delete conversation"
					onClick={() => setConfirmingDelete(true)}
					size="icon-sm"
					variant="ghost"
				>
					<Trash size={14} />
				</Button>
			)}
			<ConfirmDialog
				onOpenChange={setConfirmingDelete}
				open={confirmingDelete}
				title="Delete this conversation?"
				description={
					<>
						"{title}" and its messages are permanently deleted. Anything still
						working is stopped first. You can’t undo this.
					</>
				}
				confirmLabel="Delete"
				pendingLabel="Deleting…"
				destructive
				isPending={remove.isPending}
				error={remove.error}
				onConfirm={() => {
					if (conversationId) remove.mutate({ conversationId });
				}}
			/>
		</div>
	);
}
