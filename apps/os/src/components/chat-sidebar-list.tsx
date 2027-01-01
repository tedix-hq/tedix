import {
	conversationActivityAt,
	conversationListQueryOptions,
	conversationTitle,
	isPinned,
} from "@/components/chat-conversations";
import type {
	ConversationAction,
	ConversationListRow,
} from "@/components/conversation-list-row";
import { EntityAvatar } from "@/shared/entity-avatar";
import {
	parseTediChatConversationId,
	tediChatConversationId,
	type TediChatListRow,
} from "@/lib/chat-tedi-conversations";
import { chatShelf, useSnoozeClock } from "@/lib/chat-state";
import { shortDeadline } from "@/lib/time";
import {
	activeWorkspacesQueryOptions,
	workspaceDetailQueryOptions,
} from "@/lib/query-options/workspaces";
import { workspaceChatSearchOptions } from "@/lib/query-options/workspace-chat-search";
import { useTediProfiles } from "@/lib/use-tedi-names";
import { osQuery } from "@/lib/os-query-options";
import { ChatCircle } from "@phosphor-icons/react";
import { hasWords } from "@tedix/api-contract/utils/search-words";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

export function useConversationList({
	activeConversationId,
	workspaceId,
	extraConversations,
	personalWorkspace,
	showArchived,
	showAutomated,
}: {
	activeConversationId: string | null;
	workspaceId?: string;
	extraConversations?: readonly TediChatListRow[];
	personalWorkspace?: { id: string; organizationId: string };
	showArchived: boolean;
	showAutomated: boolean;
}) {
	const workspaces = useQuery({
		...activeWorkspacesQueryOptions(),
		enabled: false,
	});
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
					(row) => row.id === activeConversationId && row.origin === "agent",
				)
		: undefined;
	const messageSearch = useQuery(
		workspaceChatSearchOptions(
			personalWorkspace?.organizationId,
			personalWorkspace?.id,
			normalizedSearch,
		),
	);
	const homeCopies = useQuery({
		...osQuery.osWorkspaces.conversations.listHomeCopies.queryOptions(),
		retry: false,
		enabled: personalWorkspace !== undefined,
	});
	const merged = useMemo(() => {
		const byId = new Map<string, HomeConversation>();
		const copiedAt = new Map(
			homeCopies.data?.copies.map((copy) => [copy.threadId, copy.copiedAt]),
		);
		for (const page of conversations.data?.pages ?? []) {
			for (const conversation of page.conversations) {
				// An earlier chat gives way to its copy until it gets a newer message.
				// A search still finds it.
				const copied = copiedAt.get(conversation.id);
				if (
					copied &&
					!normalizedSearch &&
					conversation.id !== activeConversationId &&
					Date.parse(conversation.lastMessageAt ?? conversation.createdAt) <=
						Date.parse(copied)
				)
					continue;
				byId.set(conversation.id, conversation);
			}
		}
		if (activeAutomated) byId.set(activeAutomated.id, activeAutomated);
		const extras = new Map<string, TediChatListRow>();
		const query = normalizedSearch;
		for (const conversation of extraConversations ?? []) {
			if (query && !hasWords(conversationTitle(conversation), query)) continue;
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
				workspaceId: personalWorkspace.id,
				status: "active",
				createdAt: hit.updatedAt,
				updatedAt: hit.updatedAt,
				match: hit.match,
			};
			extras.set(id, found);
			byId.set(id, found);
		}
		return { rows: [...byId.values()], extras };
	}, [
		conversations.data,
		homeCopies.data,
		activeConversationId,
		activeAutomated,
		extraConversations,
		normalizedSearch,
		messageSearch.data,
		personalWorkspace,
	]);
	const workspaceById = new Map(
		workspaces.data?.items.map((workspace) => [workspace.id, workspace]),
	);
	const missingWorkspaces = new Set<string>();
	for (const row of merged.extras.values()) {
		if (!row.tediId && !workspaceById.has(row.workspaceId)) {
			missingWorkspaces.add(row.workspaceId);
		}
	}
	const workspaceDetails = useQueries({
		queries: Array.from(missingWorkspaces, (id) => ({
			...workspaceDetailQueryOptions(id),
			enabled: !workspaces.isFetching,
			staleTime: 60_000,
		})),
	});
	for (const { data } of workspaceDetails) {
		if (data) workspaceById.set(data.workspace.id, data.workspace);
	}
	const tediIds = new Map<string, string>();
	for (const row of merged.extras.values()) {
		const id = row.tediId ?? workspaceById.get(row.workspaceId)?.defaultTediId;
		if (id) tediIds.set(row.id, id);
	}
	const tediProfiles = useTediProfiles(tediIds.values());
	const now = useSnoozeClock([...merged.extras.values()]);
	const isAutomated = (conversation: HomeConversation) =>
		conversation.origin === "agent";
	const buildRows = (
		menuActions: (conversation: HomeConversation) => ConversationAction[],
		isConversationPending: (conversationId: string) => boolean,
	) => {
		const visibleRows = merged.rows.filter(
			(conversation) =>
				(showArchived || conversation.status !== "archived") &&
				(showAutomated ||
					!isAutomated(conversation) ||
					conversation.id === activeConversationId),
		);
		const rows = visibleRows.map((conversation): ConversationListRow => {
			const extra = merged.extras.get(conversation.id);
			const workspace = conversation.workspaceId
				? workspaceById.get(conversation.workspaceId)
				: undefined;
			const privateWorkspace = workspace?.visibility === "private";
			const tediId = tediIds.get(conversation.id);
			const tedi = tediId ? tediProfiles[tediId] : undefined;
			const shelf =
				extra && conversation.status !== "archived"
					? chatShelf(extra, now)
					: undefined;
			return {
				id: conversation.id,
				workspaceId: conversation.workspaceId,
				title: conversationTitle(conversation),
				at: conversationActivityAt(conversation),
				pinned: isPinned(conversation),
				importedSideChat: extra?.importedSideChat,
				archived: conversation.status === "archived",
				leading:
					workspace && !tediId ? (
						<EntityAvatar
							id={workspace.id}
							name={workspace.name}
							role={privateWorkspace ? "private" : undefined}
							alt={
								privateWorkspace
									? `${workspace.name} (private workspace)`
									: undefined
							}
							image={workspace.iconUrl}
							imageFit="contain"
							kind="workspace"
							className="size-5 shrink-0 rounded-md"
						/>
					) : tediId ? (
						<EntityAvatar
							id={tediId}
							name={tedi?.name ?? "Tedi"}
							image={tedi?.avatar}
							kind="tedi"
							className="size-5 shrink-0"
						/>
					) : (
						<ChatCircle
							aria-hidden
							className="size-4 shrink-0 text-kumo-subtle"
						/>
					),
				answeredBy: tediId ? (tedi?.name ?? "Tedi") : null,
				automated: isAutomated(conversation),
				match: conversation.match,
				markedUnread: !!extra?.unreadAt,
				shelf,
				shelfNote:
					normalizedSearch && shelf
						? shelf === "settled"
							? "Settled"
							: `Snoozed until ${shortDeadline(extra!.snoozedUntil!)}`
						: undefined,
				working: extra?.running === true,
				needsYou: (extra?.pendingApprovals ?? 0) > 0,
				pending: isConversationPending(conversation.id),
				takesFiles: parseTediChatConversationId(conversation.id) !== null,
				actions: menuActions(conversation),
			};
		});
		// Only duplicate titles need a second line. Keep the actual title intact
		// for rename, search and grouping, even when two chats share a minute.
		for (const chats of Map.groupBy(rows, (row) =>
			row.title.toLowerCase(),
		).values()) {
			if (chats.length < 2) continue;
			for (const [time, ties] of Map.groupBy(chats, (row) =>
				shortDeadline(row.at),
			)) {
				ties.forEach((row, index) => {
					row.activityLabel =
						ties.length === 1
							? time
							: `${time} · ${index + 1} of ${ties.length}`;
				});
			}
		}
		return rows;
	};
	return {
		search,
		setSearch,
		debouncedSearch,
		normalizedSearch,
		conversations,
		messageSearch,
		activeAutomated,
		extras: merged.extras,
		conversationsById: (ids: readonly string[]) =>
			merged.rows.filter((row) => ids.includes(row.id)),
		now,
		buildRows,
	};
}
