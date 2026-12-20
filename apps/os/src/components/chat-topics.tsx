import { useQuery } from "@tanstack/react-query";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { Button } from "@/components/kumo/button";
import { SectionTitle } from "@/components/kumo/page";
import { UnreadBadge } from "@/components/unread-badge";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import {
	activeWorkspacesQueryOptions,
	workspaceDetailQueryOptions,
	workspacePreferencesQueryOptions,
} from "@/lib/query-options/workspaces";
import { groupWorkspaceLibrary } from "@/lib/workspace-library";
import {
	unreadListQueryOptions,
	unreadSummaryQueryOptions,
	UNREAD_RECHECK_MS,
} from "@/lib/workspace-unread";

type Topic = Pick<OsWorkspace, "id" | "name" | "visibility">;

export function useChatTopics(topicId: string | null, personal?: Topic) {
	const workspaces = useQuery(activeWorkspacesQueryOptions());
	const preferences = useQuery(workspacePreferencesQueryOptions());
	const unread = useQuery(unreadSummaryQueryOptions());
	const unreadList = useQuery({
		...unreadListQueryOptions(),
		refetchInterval: UNREAD_RECHECK_MS,
	});
	const known = new Map<string, Topic>(
		(workspaces.data?.items ?? []).map((workspace) => [
			workspace.id,
			workspace,
		]),
	);
	if (personal) known.set(personal.id, personal);

	// A conversation link can open a workspace beyond the first page of the directory.
	const selected = useQuery({
		...workspaceDetailQueryOptions(topicId ?? ""),
		enabled: topicId !== null && !known.has(topicId),
	});
	if (selected.data?.workspace) {
		known.set(selected.data.workspace.id, selected.data.workspace);
	}
	const { favorites } = groupWorkspaceLibrary(
		workspaces.data?.items ?? [],
		preferences.data?.items ?? [],
		"",
	);
	const shortcuts = new Map<string, Topic>();
	if (personal) shortcuts.set(personal.id, personal);
	for (const { workspace } of favorites) shortcuts.set(workspace.id, workspace);
	const active = topicId ? known.get(topicId) : undefined;
	if (active) shortcuts.set(active.id, active);

	const unreadByChat = new Map<string, number>();
	for (const group of unreadList.data?.groups ?? []) {
		for (const item of group.items) {
			if (!item.conversationId || item.kind === "file") continue;
			const id = tediChatConversationId(group.workspaceId, item.conversationId);
			unreadByChat.set(id, (unreadByChat.get(id) ?? 0) + 1);
		}
	}

	return {
		known,
		shortcuts: [...shortcuts.values()],
		unreadByChat,
		unreadByTopic: new Map(
			unread.data?.workspaces.map(({ workspaceId, chat }) => [
				workspaceId,
				chat,
			]),
		),
	};
}

export function ChatTopics({
	activeId,
	topics,
	unread,
	onSelect,
}: {
	activeId: string | null;
	topics: readonly Topic[];
	unread: ReadonlyMap<string, number>;
	onSelect: (workspaceId: string) => void;
}) {
	if (!topics.length) return null;
	return (
		<section aria-label="Chat topics" className="grid min-w-0 gap-1">
			<SectionTitle className="m-0 px-3">Topics</SectionTitle>
			<ul className="m-0 grid min-w-0 list-none gap-1 p-0">
				{topics.map((topic) => {
					const active = activeId === topic.id;
					return (
						<li key={topic.id} className="min-w-0">
							<Button
								aria-pressed={active}
								data-chat-topic
								className="w-full justify-start gap-2 px-3 py-1 text-left"
								multiline
								onClick={() => onSelect(topic.id)}
								size="sm"
								variant={active ? "secondary" : "ghost"}
							>
								<span className="min-w-0 flex-1">
									<span className="block truncate">{topic.name}</span>
									<span className="block truncate text-kumo-subtle">
										{topic.visibility === "org"
											? "Shared with organization"
											: topic.visibility === "private"
												? "Private · owner and invited people"
												: null}
									</span>
								</span>
								<UnreadBadge count={unread.get(topic.id) ?? 0} label="unread" />
							</Button>
						</li>
					);
				})}
			</ul>
		</section>
	);
}
