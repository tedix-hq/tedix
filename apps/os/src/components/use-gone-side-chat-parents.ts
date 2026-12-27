import { useQueries } from "@tanstack/react-query";
import * as z from "zod";
import { parseTediChatConversationId } from "@/lib/chat-tedi-conversations";
import { osQuery } from "@/lib/os-query-options";
import { sideChatParentsQueryKey } from "@/lib/query-options/home";

const Ids = z.array(z.string());

/**
 * The parents of these side chats that no longer exist. A parent is looked up
 * only when the list does not hold it, and counts as there until the answer.
 */
export function useGoneSideChatParents(
	rows: readonly { id: string; sideChatParentId?: string }[],
): ReadonlySet<string> {
	const listed = new Set(rows.map((row) => row.id));
	const byWorkspace = new Map<string, Set<string>>();
	const home = new Set<string>();
	for (const { sideChatParentId: parent } of rows) {
		if (!parent || listed.has(parent)) continue;
		const address = parseTediChatConversationId(parent);
		if (!address) home.add(parent);
		else
			byWorkspace.set(
				address.workspaceId,
				(byWorkspace.get(address.workspaceId) ?? new Set()).add(
					address.conversationId,
				),
			);
	}
	const lookups = [...byWorkspace].flatMap(([workspaceId, ids]) => {
		const sorted = [...ids].sort();
		return Array.from({ length: Math.ceil(sorted.length / 90) }, (_, page) => ({
			workspaceId,
			ids: sorted.slice(page * 90, (page + 1) * 90),
		}));
	});
	const inWorkspaces = useQueries({
		queries: lookups.map(({ workspaceId, ids }) => ({
			queryKey: sideChatParentsQueryKey(workspaceId, ids),
			queryFn: async ({ signal }: { signal: AbortSignal }) => {
				const response = await fetch(
					`/workspace/${workspaceId}/chat?exists=${ids.join(",")}`,
					{ signal, credentials: "include" },
				);
				// A workspace that is gone, or closed to the person, has no parent
				// to open the side chat from.
				if (response.status === 403 || response.status === 404) return [];
				if (!response.ok) throw new Error("Could not check for parent chats.");
				return Ids.parse(await response.json());
			},
		})),
	});
	const homeIds = [...home].sort();
	const inHome = useQueries({
		queries: homeIds.map((conversationId) =>
			osQuery.kernelRuntime.listConversations.queryOptions({
				input: { conversationId, includeArchived: true, limit: 1 },
			}),
		),
	});
	const gone = new Set<string>();
	lookups.forEach(({ workspaceId, ids }, index) => {
		const found = inWorkspaces[index]?.data;
		if (!found) return;
		for (const id of ids)
			if (!found.includes(id)) gone.add(`ws:${workspaceId}:${id}`);
	});
	homeIds.forEach((id, index) => {
		const found = inHome[index]?.data;
		if (found && !found.conversations.some((row) => row.id === id))
			gone.add(id);
	});
	return gone;
}
