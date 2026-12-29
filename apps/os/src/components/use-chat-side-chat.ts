import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import * as z from "zod";
import type { SideChatSession } from "@/components/chat-side-chat";
import { toast } from "@/components/kumo/toast";
import { parseTediChatConversationId } from "@/lib/chat-tedi-conversations";
import { errorMessage } from "@/lib/orpc-error";
import { sideChatsQueryKey } from "@/lib/query-options/home";
import { writeWorkspaceChatDraft } from "@/lib/workspace-chat-draft";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";

function draftListKey(
	workspaceId: string | undefined,
	parentId: string | null,
) {
	return `tedix.side-chat-drafts.${workspaceId}.${parentId}`;
}

function drafts(key: string) {
	try {
		return z
			.array(z.string().startsWith("side:"))
			.parse(JSON.parse(sessionStorage.getItem(key) ?? "[]"));
	} catch {
		return [];
	}
}

export function useChatSideChat({
	activeConversationId: parentId,
	openPrivateWorkspace,
	workspaceId,
	conversations,
}: {
	activeConversationId: string | null;
	openPrivateWorkspace: (() => Promise<{ id: string }>) | undefined;
	workspaceId?: string;
	/** The private workspace's newest chats; absent without a connection to it. */
	conversations: readonly ConversationSummary[] | undefined;
}) {
	const key = draftListKey(workspaceId, parentId);
	const [local, setLocal] = useState<SideChatSession[]>([]);
	const [closed, setClosed] = useState<string[]>([]);
	const [selected, select] = useState<string>();
	const [sideOpen, setSideOpen] = useState(false);
	const [request, setRequest] = useState(0);
	const [scope, setScope] = useState({ parentId, workspaceId });
	if (scope.parentId !== parentId || scope.workspaceId !== workspaceId) {
		setScope({ parentId, workspaceId });
		// Learning the workspace's id keeps the side chat that asked for it.
		if (scope.parentId !== parentId || scope.workspaceId) {
			setLocal([]);
			setClosed([]);
			select(undefined);
			setSideOpen(false);
		}
	}
	// The socket only carries the newest page, and a workspace has none to the
	// private chats. Read the side chats directly, without making the person
	// scroll the main list to find them.
	const older = useQuery({
		queryKey: sideChatsQueryKey(workspaceId, parentId),
		enabled: Boolean(
			parentId &&
			workspaceId &&
			(!conversations || conversations.length >= 150),
		),
		queryFn: async ({ signal }) => {
			const response = await fetch(
				`/workspace/${workspaceId}/chat?sideChatParentId=${encodeURIComponent(parentId!)}`,
				{ signal, credentials: "include" },
			);
			if (!response.ok) throw new Error("Could not load side chats.");
			return z
				.array(z.object({ id: z.string(), title: z.string().nullable() }))
				.parse(await response.json());
		},
	});
	const saved = new Map(older.data?.map((row) => [row.id, row.title]));
	for (const row of conversations ?? []) {
		if (row.sideChatParentId === parentId && !row.archivedAt)
			saved.set(row.id, row.title);
		else if (row.archivedAt) saved.delete(row.id);
	}
	useEffect(() => {
		if (!workspaceId || !parentId) return;
		setLocal((current) => [
			...current,
			...drafts(key)
				.filter((id) => !current.some((tab) => tab.id === id))
				.map((id) => ({ id, parentId, workspaceId, trigger: null })),
		]);
	}, [key, parentId, workspaceId]);
	// A restored tab has no callback from its creation. Route it only to
	// the composer currently mounted for this parent.
	const parentDraft = useMemo(
		() => ({ current: null as null | ((text: string) => boolean) }),
		[key],
	);
	const appendToParent = (text: string) => parentDraft.current?.(text) ?? false;
	const sessions: SideChatSession[] = local
		.filter(
			(tab) => tab.parentId === parentId && tab.workspaceId === workspaceId,
		)
		.map((tab) => ({
			...tab,
			appendToParent,
			title: tab.conversationId ? saved.get(tab.conversationId) : null,
		}));
	if (parentId && workspaceId)
		for (const [conversationId, title] of saved) {
			if (!local.some((tab) => tab.conversationId === conversationId))
				sessions.push({
					id: conversationId,
					conversationId,
					title,
					appendToParent,
					parentId,
					workspaceId,
					trigger: null,
				});
		}
	const tabs = sessions.filter((tab) => !closed.includes(tab.id));
	const sideChat = tabs.find((tab) => tab.id === selected) ?? tabs[0];
	useEffect(() => {
		if (sideChat) select(sideChat.id);
	}, [sideChat?.id]);
	function show(id: string) {
		setClosed((ids) => ids.filter((item) => item !== id));
		select(id);
		setRequest((value) => value + 1);
		setSideOpen(true);
	}
	function forgetDraft(id: string) {
		try {
			sessionStorage.setItem(
				key,
				JSON.stringify(drafts(key).filter((item) => item !== id)),
			);
		} catch {
			/* Drafts still work in memory. */
		}
	}
	function close(id: string) {
		const tab = tabs.find((item) => item.id === id);
		if (!tab) return;
		if (tab.conversationId) setClosed((ids) => [...ids, id]);
		else {
			forgetDraft(id);
			writeWorkspaceChatDraft(id, null, "");
			setLocal((items) => items.filter((item) => item.id !== id));
		}
		if (tabs.length === 1) setSideOpen(false);
	}
	function created(id: string, conversationId: string) {
		forgetDraft(id);
		setLocal((items) =>
			items.map((item) =>
				item.id === id ? { ...item, conversationId } : item,
			),
		);
	}
	const active = parseTediChatConversationId(parentId);
	const nested =
		active?.workspaceId === workspaceId &&
		conversations?.some(
			(row) => row.id === active?.conversationId && row.sideChatParentId,
		);
	const startSideChat =
		parentId && openPrivateWorkspace && !nested
			? async (text: string, options?: { ask: true }) => {
					const ask = options?.ask && text ? text : undefined;
					const trigger =
						document.activeElement instanceof HTMLElement
							? document.activeElement
							: null;
					try {
						const workspace = await openPrivateWorkspace();
						const id = `side:${crypto.randomUUID()}`;
						if (text)
							writeWorkspaceChatDraft(
								id,
								null,
								ask ?? `Discuss this from my parent chat:\n\n${text}`,
							);
						const draftKey = draftListKey(workspace.id, parentId);
						try {
							sessionStorage.setItem(
								draftKey,
								JSON.stringify([...drafts(draftKey), id]),
							);
						} catch {
							/* Storage is optional. */
						}
						setLocal((items) => [
							...items,
							{
								id,
								parentId,
								workspaceId: workspace.id,
								trigger,
								...(ask ? { ask } : {}),
							},
						]);
						show(id);
					} catch (error) {
						toast.error(
							errorMessage(error, "Could not open your private side chat."),
						);
					}
				}
			: undefined;
	return {
		request,
		sideChat,
		tabs,
		sessions,
		sideOpen,
		setSideOpen,
		startSideChat: startSideChat
			? { start: startSideChat, parentDraft }
			: undefined,
		show,
		close,
		created,
	};
}
