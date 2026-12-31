import { germanCopy } from "@/shared/os-copy-de";
import { CaretDown, CaretUp, LockSimple, Users } from "@phosphor-icons/react";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { UnreadBadge } from "@/components/unread-badge";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import {
	activeWorkspacesQueryOptions,
	workspaceDetailQueryOptions,
	workspacePreferencesQueryOptions,
} from "@/lib/query-options/workspaces";
import { groupWorkspaceLibrary } from "@/lib/workspace-library";
import {
	unreadListQueryOptions,
	unreadSummaryQueryOptions,
} from "@/lib/workspace-unread";

type Topic = Pick<OsWorkspace, "id" | "name" | "visibility">;

export function useChatTopics(topicId: string | null, personal?: Topic) {
	const workspaces = useQuery(activeWorkspacesQueryOptions());
	const preferences = useQuery(workspacePreferencesQueryOptions());
	const unread = useQuery(unreadSummaryQueryOptions());
	const unreadList = useQuery({
		...unreadListQueryOptions(),
		meta: LIVE_QUERY_META,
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
	if (selected.data?.workspace && !known.has(selected.data.workspace.id)) {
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
	const [expanded, setExpanded] = useState(false);
	if (!topics.length) return null;
	const compact = topics.filter(
		(topic, index) => index < 4 || topic.id === activeId,
	);
	const more = topics.length - compact.length;
	return (
		<section
			aria-label={germanCopy("Chat topics", "Chat-Themen")}
			className="grid min-w-0 gap-1"
		>
			<div className="flex min-h-7 items-center justify-between pl-3">
				<Text
					as="h2"
					className="m-0"
					role="label"
					tone="secondary"
					weight="medium"
				>
					{germanCopy("Topics", "Themen")}
				</Text>
				{more > 0 ? (
					<Button
						aria-expanded={expanded}
						size="xs"
						variant="ghost"
						onClick={() => setExpanded(!expanded)}
						icon={
							expanded ? <CaretUp aria-hidden /> : <CaretDown aria-hidden />
						}
					>
						{expanded ? "Show less" : `Show all (${topics.length})`}
					</Button>
				) : null}
			</div>
			<ul className="m-0 grid min-w-0 list-none gap-0.5 p-0">
				{(expanded ? topics : compact).map((topic) => {
					const active = topic.id === activeId;
					const scope =
						topic.visibility === "org"
							? germanCopy(
									"Shared with organization",
									"Mit der Organisation geteilt",
								)
							: topic.visibility === "private"
								? germanCopy(
										"Private · owner and invited people",
										"Privat · nur für Eigentümer und eingeladene Personen",
									)
								: null;
					const Icon = topic.visibility === "org" ? Users : LockSimple;
					return (
						<li key={topic.id} className="min-w-0">
							<Button
								aria-pressed={active}
								data-chat-topic
								title={scope ? `${topic.name} — ${scope}` : topic.name}
								className="w-full justify-start gap-2 px-3 text-left font-normal! aria-pressed:font-medium!"
								onClick={() => onSelect(topic.id)}
								size="sm"
								variant={active ? "secondary" : "ghost"}
							>
								{scope ? (
									<Icon
										aria-hidden
										className="shrink-0 text-kumo-subtle"
										size={16}
									/>
								) : null}
								<span className="min-w-0 flex-1 truncate">{topic.name}</span>
								{scope ? <span className="sr-only">{scope}</span> : null}
								<UnreadBadge count={unread.get(topic.id) ?? 0} label="unread" />
							</Button>
						</li>
					);
				})}
			</ul>
		</section>
	);
}
