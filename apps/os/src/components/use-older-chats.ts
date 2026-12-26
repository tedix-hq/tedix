import { useInfiniteQuery } from "@tanstack/react-query";
import type { WorkspaceRecentChat } from "@tedix/api-contract/schemas/workspace-unread";
import { useEffect, useRef, useState } from "react";
import * as z from "zod";
import { osApi } from "@/lib/api";
import {
	recentWorkspaceChatRows,
	tediChatListRows,
	type TediChatListRow,
} from "@/lib/chat-tedi-conversations";
import {
	olderChatsQueryKey,
	olderWorkspaceChatsQueryKey,
} from "@/lib/recent-workspace-chats-cache";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";

/**
 * The /chat list opens with the newest chats only: 200 from the private
 * workspace's connection and 50 from other workspaces. These read the pages
 * after them, once the reader reaches the end of the list. The thresholds sit
 * below those sizes so a few deletions do not hide older chats.
 */
const PRIVATE_MAY_HAVE_OLDER = 150;
const OTHERS_MAY_HAVE_OLDER = 40;

type Cursor = { at: string; id: string; pinned: boolean };

/** The last of the loaded rows in the list's own order: pinned, then recency. */
export function oldestCursor(rows: readonly Cursor[]): Cursor | null {
	let oldest: Cursor | null = null;
	for (const row of rows)
		if (
			!oldest ||
			(oldest.pinned && !row.pinned) ||
			(oldest.pinned === row.pinned &&
				(row.at < oldest.at || (row.at === oldest.at && row.id < oldest.id)))
		)
			oldest = row;
	return oldest;
}

const OlderPageSchema = z.object({
	conversations: z.array(z.custom<ConversationSummary>()),
	more: z.boolean(),
});

/**
 * Older pages continue from the oldest row of the newest page. That row only
 * moves newer when the newest page is replaced; read the pages again then, so
 * no chat falls between the two.
 */
function useRefetchOnGap(
	edge: Cursor | null,
	active: boolean,
	refetch: () => unknown,
) {
	const seen = useRef(edge);
	useEffect(() => {
		const before = seen.current;
		seen.current = edge;
		if (active && before && edge && edge.at > before.at) void refetch();
	}, [edge?.at, edge?.id, active]);
}

/** One workspace's conversations past the newest ones its connection sent. */
export function useOlderConversations(
	workspace: { id: string; organizationId?: string } | null,
	loaded: readonly ConversationSummary[],
	archived: boolean,
) {
	const list = loaded.filter(
		(row) => Boolean(row.archivedAt) === archived && !row.olderThanPage,
	);
	const edge = oldestCursor(
		list.map((row) => ({
			at: row.updatedAt,
			id: row.id,
			pinned: Boolean(row.pinnedAt),
		})),
	);
	const edgeRef = useRef(edge);
	edgeRef.current = edge;
	const [wanted, setWanted] = useState(false);
	const query = useInfiniteQuery({
		queryKey: olderChatsQueryKey(workspace, archived),
		enabled: wanted && workspace !== null,
		initialPageParam: null as Cursor | null,
		queryFn: async ({ pageParam, signal }) => {
			const from = pageParam ?? edgeRef.current!;
			const search = new URLSearchParams({
				before: from.at,
				beforeId: from.id,
				...(from.pinned ? { pinned: "1" } : {}),
				...(archived ? { archived: "1" } : {}),
			});
			const response = await fetch(
				`/workspace/${workspace!.id}/chat?${search}`,
				{ signal, credentials: "include" },
			);
			if (!response.ok) throw new Error("Could not load older chats.");
			return OlderPageSchema.parse(await response.json());
		},
		getNextPageParam: (page) => {
			const last = page.more ? page.conversations.at(-1) : undefined;
			return last
				? {
						at: last.updatedAt,
						id: last.id,
						pinned: Boolean(last.pinnedAt),
					}
				: undefined;
		},
	});
	useRefetchOnGap(edge, wanted, query.refetch);
	return {
		rows: query.data?.pages.flatMap((page) => page.conversations) ?? [],
		query,
		hasMore: wanted ? query.hasNextPage : list.length >= PRIVATE_MAY_HAVE_OLDER,
		load() {
			if (!wanted) setWanted(true);
			else void query.fetchNextPage();
		},
	};
}

function useOlderWorkspaceChats(
	workspace: { id: string; organizationId: string } | null,
	loaded: readonly WorkspaceRecentChat[],
) {
	const edge = oldestCursor(
		loaded.map((chat) => ({
			at: chat.lastMessageAt,
			id: chat.conversationId,
			pinned: Boolean(chat.pinnedAt),
		})),
	);
	const edgeRef = useRef(edge);
	edgeRef.current = edge;
	const [wanted, setWanted] = useState(false);
	const query = useInfiniteQuery({
		queryKey: olderWorkspaceChatsQueryKey(workspace?.id),
		enabled: wanted,
		initialPageParam: null as { at: string; id: string } | null,
		queryFn: ({ pageParam, signal }) => {
			const { at, id } = pageParam ?? edgeRef.current!;
			return osApi.workspaceUnread.recentChats(
				{
					before: { at, id },
					...(workspace ? { exceptWorkspaceId: workspace.id } : {}),
				},
				{ signal },
			);
		},
		getNextPageParam: (page) => {
			const last = page.more ? page.chats.at(-1) : undefined;
			return last
				? { at: last.lastMessageAt, id: last.conversationId }
				: undefined;
		},
	});
	useRefetchOnGap(edge, wanted, query.refetch);
	return {
		rows: query.data?.pages.flatMap((page) => page.chats) ?? [],
		query,
		hasMore: wanted
			? query.hasNextPage
			: loaded.length >= OTHERS_MAY_HAVE_OLDER,
		load() {
			if (!wanted) setWanted(true);
			else void query.fetchNextPage();
		},
	};
}

export type OlderChats = {
	rows: readonly TediChatListRow[];
	/** More chats exist, or may, past the ones listed. */
	hasMore: boolean;
	loading: boolean;
	error: Error | null;
	/** Reads the next page; `includeArchived` while the list shows them. */
	load(includeArchived: boolean): void;
	retry(): void;
};

export function useOlderChats(
	personalWorkspace: { id: string; organizationId: string } | null,
	privateChats: readonly ConversationSummary[],
	workspaceChats: readonly WorkspaceRecentChat[],
	includeArchived: boolean,
): OlderChats {
	const active = useOlderConversations(personalWorkspace, privateChats, false);
	const archived = useOlderConversations(personalWorkspace, privateChats, true);
	const others = useOlderWorkspaceChats(personalWorkspace, workspaceChats);
	const sources = includeArchived
		? [active, archived, others]
		: [active, others];
	const rows = [
		...(personalWorkspace
			? tediChatListRows(
					personalWorkspace.id,
					personalWorkspace.organizationId,
					[...active.rows, ...archived.rows],
				)
			: []),
		...recentWorkspaceChatRows(
			others.rows,
			personalWorkspace?.organizationId ?? "",
			personalWorkspace?.id,
		),
	];
	return {
		rows,
		hasMore: sources.some((source) => source.hasMore),
		loading: sources.some((source) => source.query.isFetching),
		error: sources.find((source) => source.query.error)?.query.error ?? null,
		load() {
			for (const source of sources)
				if (source.hasMore && !source.query.isFetching && !source.query.error)
					source.load();
		},
		retry() {
			for (const source of sources)
				if (source.query.error) void source.query.refetch();
		},
	};
}
