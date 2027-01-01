import {
	keepPreviousData,
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
	inboxUpdateRef,
	unreadItemAsks,
	type InboxUpdateRef,
	type WorkspaceUnreadAnchor,
	type WorkspaceUnreadList,
	type WorkspaceUnreadState,
} from "@tedix/api-contract/schemas/workspace-unread";
import { toast } from "@/components/kumo/toast";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";
import { dayKey, startOfToday } from "@/lib/time";
import { useToday } from "@/lib/use-today";
import { subscribeOutputRevisionNotices } from "@/lib/output-revision-notices";
import { showConversationOnScreen } from "@/lib/workspace-toasts";
import { germanCopy } from "@/shared/os-copy-de";

/**
 * What is new for the signed-in person: chat messages, agent results and file
 * changes by others, per workspace.
 *
 * The server says when any of it may have changed (the "unread" notice in
 * `live-changes.ts`), after a reconnect everything is read again, and coming
 * back to the tab reads it too. The workspace on screen also has its room and
 * its chat connection. Nothing here runs on a timer.
 */

/** The activity feed trails a write by a moment; wait before re-reading. */
const UNREAD_REFRESH_DELAY_MS = 1_200;

/** The day decides which of the person's tasks are due. */
function readerToday() {
	const now = new Date();
	return { day: dayKey(now.toISOString()), instant: startOfToday(now) };
}

export const unreadSummaryQueryOptions = () => ({
	...osQuery.workspaceUnread.summary.queryOptions({
		input: { today: readerToday() },
	}),
	placeholderData: keepPreviousData,
	meta: LIVE_QUERY_META,
	staleTime: 15_000,
	refetchOnWindowFocus: true,
});

export const workspaceUnreadQueryOptions = (workspaceId: string) => ({
	...osQuery.workspaceUnread.workspace.queryOptions({ input: { workspaceId } }),
	meta: LIVE_QUERY_META,
	staleTime: 15_000,
	refetchOnWindowFocus: true,
});

export const workspaceChatApprovalsQueryOptions = () =>
	osQuery.workspaceUnread.chatApprovals.queryOptions({ input: {} });

/** After this person decided or was asked in a chat, so every count agrees. */
export function useRefreshChatApprovals(
	conversationId: string | null,
	waiting: number,
) {
	const queryClient = useQueryClient();
	const known = useRef({ conversationId, waiting });
	useEffect(() => {
		const before = known.current;
		known.current = { conversationId, waiting };
		// Opening another chat is not a change in what waits.
		if (before.conversationId !== conversationId || before.waiting === waiting)
			return;
		const { queryKey } = workspaceChatApprovalsQueryOptions();
		// Only where a count already uses it; the sidebar does not refetch alone.
		if (queryClient.getQueryData(queryKey) !== undefined)
			void queryClient
				.fetchQuery({
					...workspaceChatApprovalsQueryOptions(),
					staleTime: 0,
				})
				.catch(() => undefined);
	}, [queryClient, conversationId, waiting]);
}

export const unreadListQueryOptions = () => ({
	...osQuery.workspaceUnread.list.queryOptions({
		input: { today: readerToday() },
	}),
	placeholderData: keepPreviousData,
	meta: LIVE_QUERY_META,
	staleTime: 0,
});

/** The group id of task news, which belongs to no workspace. */
export const TASK_NEWS_GROUP = "work";

/** The group id of files, apps and workspaces shared with the person. */
export const SHARES_GROUP = "shared";
export const TEAM_GROUP = "team";
const CHAT_CORRECTIONS_GROUP = "chat-corrections";

export function unreadNoticeGroups(list: WorkspaceUnreadList | undefined) {
	const groups = (list?.groups ?? []).flatMap((group) => {
		const items = group.items.filter((item) => item.kind !== "needs_decision");
		return items.length ? [{ ...group, items }] : [];
	});
	const items = [...(list?.workMentions ?? []), ...(list?.taskNews ?? [])].sort(
		(a, b) => b.occurredAt.localeCompare(a.occurredAt),
	);
	const shares = list?.shares ?? [];
	const joins = list?.memberJoins ?? [];
	const corrections = list?.chatCorrections ?? [];
	return [
		...(corrections.length
			? [
					{
						workspaceId: CHAT_CORRECTIONS_GROUP,
						workspaceName: germanCopy("Chat corrections", "Chatkorrekturen"),
						latestAt: corrections[0]!.occurredAt,
						items: corrections,
					},
				]
			: []),
		...(joins.length
			? [
					{
						workspaceId: TEAM_GROUP,
						workspaceName: "Team",
						latestAt: joins[0]!.occurredAt,
						items: joins,
					},
				]
			: []),
		...(shares.length
			? [
					{
						workspaceId: SHARES_GROUP,
						workspaceName: germanCopy("Shared with you", "Mit dir geteilt"),
						latestAt: shares[0]!.occurredAt,
						items: shares,
					},
				]
			: []),
		...(items.length
			? [
					{
						workspaceId: TASK_NEWS_GROUP,
						workspaceName: germanCopy("Work", "Aufgaben"),
						latestAt: items[0]!.occurredAt,
						items,
					},
				]
			: []),
		...groups,
	];
}

/** A long agent turn takes a few seconds to reach the feed; look once more. */
const UNREAD_SECOND_LOOK_MS = 6_000;
let refreshTimers: ReturnType<typeof setTimeout>[] = [];

/**
 * Re-read every unread query shortly after something changed, and once more
 * a few seconds later. Calls made in between restart both, so a burst of
 * activity still costs two reads.
 */
export function refreshUnread(queryClient: QueryClient) {
	for (const timer of refreshTimers) clearTimeout(timer);
	refreshTimers = [UNREAD_REFRESH_DELAY_MS, UNREAD_SECOND_LOOK_MS].map(
		(delay) =>
			setTimeout(
				() =>
					void queryClient.invalidateQueries({
						queryKey: osQuery.workspaceUnread.key(),
					}),
				delay,
			),
	);
}

/** The same bounded notice count used by Inbox and Activity. */
export function useUnreadNoticeCount() {
	useToday();
	const { data } = useQuery(unreadSummaryQueryOptions());
	return { count: data?.total ?? 0, partial: data?.partial ?? false };
}

export function unreadNoticeCountLabel(count: number, partial = false) {
	return germanCopy(
		`${count}${partial ? " or more" : ""} unread`,
		`${partial ? "Mindestens " : ""}${count} ungelesen`,
	);
}

/** Unread counts for one workspace, from the shared summary. */
export function useWorkspaceUnreadCount(workspaceId: string): number {
	const summary = useQuery(unreadSummaryQueryOptions());
	return (
		summary.data?.workspaces.find((entry) => entry.workspaceId === workspaceId)
			?.total ?? 0
	);
}

export function useMarkWorkspaceRead() {
	const queryClient = useQueryClient();
	return useMutation({
		...osQuery.workspaceUnread.markRead.mutationOptions(),
		onSuccess: (state: WorkspaceUnreadState) => {
			queryClient.setQueryData(
				osQuery.workspaceUnread.workspace.queryKey({
					input: { workspaceId: state.workspaceId },
				}),
				state,
			);
			void queryClient.invalidateQueries({
				queryKey: osQuery.workspaceUnread.summary.key(),
			});
			void queryClient.invalidateQueries({
				queryKey: osQuery.workspaceUnread.list.key(),
			});
		},
	});
}

/**
 * Turn notifications for one workspace conversation on or off for the
 * signed-in person. The answer carries the workspace's new unread state; if
 * the change does not go through, the state is read again as it is.
 */
export function setChatNotifications(
	queryClient: QueryClient,
	input: { workspaceId: string; conversationId: string; on: boolean },
): void {
	void import("./api")
		.then(({ osApi }) => osApi.workspaceUnread.setChatNotifications(input))
		.then((state) => {
			queryClient.setQueryData(
				osQuery.workspaceUnread.workspace.queryKey({
					input: { workspaceId: state.workspaceId },
				}),
				state,
			);
			void queryClient.invalidateQueries({
				queryKey: osQuery.workspaceUnread.summary.key(),
			});
			void queryClient.invalidateQueries({
				queryKey: osQuery.workspaceUnread.list.key(),
			});
		})
		.catch(() =>
			queryClient.invalidateQueries({
				queryKey: osQuery.workspaceUnread.key(),
			}),
		);
}

export function inboxUpdateRefs(
	groups: ReturnType<typeof unreadNoticeGroups>,
): InboxUpdateRef[] {
	return groups.flatMap(({ workspaceId, items }) =>
		items
			.filter((item) => !unreadItemAsks(item))
			.map((item) =>
				inboxUpdateRef(
					item,
					[
						TASK_NEWS_GROUP,
						SHARES_GROUP,
						TEAM_GROUP,
						CHAT_CORRECTIONS_GROUP,
					].includes(workspaceId)
						? undefined
						: workspaceId,
				),
			),
	);
}

export function useMarkInboxUpdatesRead() {
	const queryClient = useQueryClient();
	return useMutation({
		...osQuery.workspaceUnread.markInboxUpdatesRead.mutationOptions(),
		onSuccess: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.workspaceUnread.key(),
			}),
		onError: () =>
			toast.error(
				germanCopy(
					"Could not mark updates as read.",
					"Die Neuigkeiten konnten nicht als gelesen markiert werden.",
				),
			),
	});
}

export function lookingAtTab(): boolean {
	return document.visibilityState === "visible" && document.hasFocus();
}

/**
 * Unread state of the workspace on screen. It re-reads when a file in the
 * workspace is saved, when the room connection returns, and when `signal`
 * changes (the page passes a value that moves with chat activity).
 *
 * `viewing` names what the person has in front of them. Anything unread there
 * is marked read while the tab is visible and focused, so a message that
 * arrives in the open conversation never becomes a badge. The open
 * conversation is marked only while `chatCaughtUp` says its transcript has
 * loaded and its latest message is in view; a chat still replaying, restored
 * at an older row or scrolled up keeps its new messages unread.
 */
export function useWorkspaceUnread(
	workspaceId: string,
	options: {
		/** False while no workspace is selected; nothing is read or marked. */
		enabled?: boolean;
		signal?: unknown;
		viewing?: {
			conversationId?: string | null;
			outputId?: string | null;
			chatCaughtUp?: boolean;
		};
	} = {},
) {
	const queryClient = useQueryClient();
	const enabled = options.enabled ?? true;
	const {
		data: unread,
		isFetching,
		dataUpdatedAt,
	} = useQuery({
		...workspaceUnreadQueryOptions(workspaceId),
		enabled,
	});
	const { mutate, isPending } = useMarkWorkspaceRead();
	// The automatic mark the server last refused, with the unread read it was
	// based on. The same mark is not sent again until a new read or a focus.
	const refused = useRef<string | null>(null);

	useEffect(() => {
		if (!enabled) return;
		return subscribeOutputRevisionNotices(workspaceId, () =>
			refreshUnread(queryClient),
		);
	}, [enabled, queryClient, workspaceId]);

	const firstSignal = useRef(true);
	const { signal } = options;
	useEffect(() => {
		if (firstSignal.current) {
			firstSignal.current = false;
			return;
		}
		refreshUnread(queryClient);
	}, [queryClient, signal]);

	const conversationId = options.viewing?.conversationId ?? null;
	const outputId = options.viewing?.outputId ?? null;
	// A conversation on screen needs no notice elsewhere in the app.
	useEffect(() => {
		if (!enabled || !conversationId) return;
		return showConversationOnScreen({ workspaceId, conversationId });
	}, [conversationId, enabled, workspaceId]);
	// The first visit starts the person's marker; nothing older is ever unread.
	const started = useRef<string | null>(null);
	useEffect(() => {
		if (!enabled || started.current === workspaceId) return;
		started.current = workspaceId;
		mutate({ workspaceId, target: { type: "visit" } });
	}, [enabled, mutate, workspaceId]);

	const unreadHere =
		enabled && unread?.workspaceId === workspaceId ? unread : undefined;
	const openChat =
		enabled && conversationId
			? JSON.stringify([workspaceId, conversationId])
			: null;
	const anchor = unreadHere?.conversations.find(
		(entry) => entry.conversationId === conversationId,
	)?.firstUnread;
	// Freeze the opening observation before the automatic read mark clears it.
	// A cached empty state can still be waiting for its refresh.
	const [opening, setOpening] = useState<{
		chat: string | null;
		anchor?: WorkspaceUnreadAnchor | null;
	}>({ chat: null });
	const observed = unreadHere && (anchor || !isFetching);
	if (
		opening.chat !== openChat ||
		(openChat && opening.anchor === undefined && observed)
	) {
		setOpening({
			chat: openChat,
			anchor: openChat && observed ? (anchor ?? null) : undefined,
		});
	}
	// The newest row the person has on screen bounds the mark, so a reply that
	// arrives while it is on its way stays unread.
	const chatPosition =
		conversationId === null
			? 0
			: (unreadHere?.conversations ?? []).reduce(
					(newest, entry) =>
						entry.conversationId === conversationId ||
						entry.conversationId === ""
							? Math.max(newest, entry.position)
							: newest,
					0,
				);
	const chatUnread = chatPosition > 0 && !!options.viewing?.chatCaughtUp;
	const fileUnread =
		outputId !== null && !!unreadHere?.fileIds.includes(outputId);
	useEffect(() => {
		if (isPending || (!chatUnread && !fileUnread)) return;
		const mark = (retry: boolean) => {
			if (!lookingAtTab()) return;
			const target =
				chatUnread && conversationId
					? {
							type: "chat" as const,
							conversationId,
							position: chatPosition,
						}
					: fileUnread && outputId
						? { type: "file" as const, outputId }
						: null;
			if (!target) return;
			const attempt = JSON.stringify([workspaceId, target, dataUpdatedAt]);
			if (!retry && refused.current === attempt) return;
			refused.current = null;
			mutate(
				{ workspaceId, target },
				{
					onError: () => {
						refused.current = attempt;
					},
				},
			);
		};
		const retry = () => mark(true);
		mark(false);
		window.addEventListener("focus", retry);
		document.addEventListener("visibilitychange", retry);
		return () => {
			window.removeEventListener("focus", retry);
			document.removeEventListener("visibilitychange", retry);
		};
	}, [
		chatPosition,
		chatUnread,
		conversationId,
		dataUpdatedAt,
		fileUnread,
		isPending,
		mutate,
		outputId,
		workspaceId,
	]);

	return {
		unread: unreadHere,
		firstUnread:
			opening.chat === openChat ? (opening.anchor ?? undefined) : undefined,
	};
}
