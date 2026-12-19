import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import { relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { Button } from "./kumo/button";
import { Link } from "./kumo/link";
import { Text } from "./kumo/text";
import { UnreadBadge } from "./unread-badge";
import { latestLinkedWork, LinkedWorkCard } from "./workspace-chat-linked-work";

const PREVIEW_LIMIT = 3;

function lastMessage(row: ConversationSummary) {
	return row.lastTurnAt ?? row.updatedAt;
}

export function WorkspaceChatBriefActivity({
	workspaceId,
	conversations,
	turns,
	conversationId,
	hasEarlier,
	catchingUp,
	unread,
	loadEarlier,
	onSelect,
}: {
	workspaceId: string;
	conversations: ConversationSummary[];
	turns: ChatTurn[];
	conversationId: string | null;
	hasEarlier: boolean;
	catchingUp: boolean;
	unread?: ReadonlyMap<string, number>;
	loadEarlier?: () => void;
	onSelect: (id: string) => void;
}) {
	const files = useQuery({
		...osQuery.osWorkspaces.workspaces.activity.queryOptions({
			input: { workspaceId, kinds: ["output"], limit: PREVIEW_LIMIT },
		}),
		staleTime: 15_000,
		refetchInterval: 15_000,
	});
	const recent = conversations
		.filter((row) => !row.archivedAt)
		.sort(
			(a, b) =>
				Number(Boolean(unread?.get(b.id))) -
					Number(Boolean(unread?.get(a.id))) ||
				lastMessage(b).localeCompare(lastMessage(a)),
		)
		.slice(0, PREVIEW_LIMIT);
	const requests = conversations.filter((row) => row.pendingApprovals);
	const work = latestLinkedWork(
		turns.filter((turn) => turn.conversationId === conversationId),
	);
	const active = work.filter(
		(card) =>
			card.disposition === "accepted" &&
			(card.waiting || !card.attempt?.outcome),
	);
	const otherWork = work.filter((card) => !active.includes(card));
	const renderCard = (card: (typeof work)[number]) => (
		<LinkedWorkCard key={card.workItemId} card={card} />
	);
	return (
		<>
			<section className="grid gap-1" aria-label="Needs you">
				<Text as="h3" role="label">
					Needs you
				</Text>
				{requests.length ? (
					requests.map((row) => (
						<Button
							key={row.id}
							size="sm"
							variant="ghost"
							className="min-w-0 justify-between"
							onClick={() => onSelect(row.id)}
						>
							<span className="truncate">
								{sanitizeUntrustedText(row.title || "Conversation")}
							</span>
							<span className="shrink-0">
								Needs review · {row.pendingApprovals}
							</span>
						</Button>
					))
				) : (
					<Text role="caption" tone="secondary">
						No chat approvals shown.
					</Text>
				)}
			</section>
			{conversationId && (
				<section className="grid gap-2" aria-label="Work in this chat">
					<Text as="h3" role="label">
						Active work in this chat
					</Text>
					{catchingUp ? (
						<Text role="caption" tone="secondary">
							Loading linked work…
						</Text>
					) : active.length ? (
						active.slice(0, PREVIEW_LIMIT).map(renderCard)
					) : (
						<Text role="caption" tone="secondary">
							No active linked work in loaded messages.
						</Text>
					)}
					{active.length > PREVIEW_LIMIT && (
						<details>
							<summary>More active work</summary>
							<div className="mt-2 grid gap-2">
								{active.slice(PREVIEW_LIMIT).map(renderCard)}
							</div>
						</details>
					)}
					{otherWork.length > 0 && (
						<details>
							<summary>Other linked work</summary>
							<div className="mt-2 grid gap-2">{otherWork.map(renderCard)}</div>
						</details>
					)}
					{hasEarlier && loadEarlier && (
						<Button size="sm" variant="ghost" onClick={loadEarlier}>
							Check earlier messages for linked work
						</Button>
					)}
				</section>
			)}
			<section className="grid gap-1" aria-label="Recent changes">
				<Text as="h3" role="label">
					Recent changes
				</Text>
				{recent.map((row) => (
					<Button
						key={row.id}
						size="sm"
						variant="ghost"
						className="min-w-0 justify-between"
						onClick={() => onSelect(row.id)}
					>
						<span className="truncate">
							{sanitizeUntrustedText(row.title || "Conversation")}
						</span>
						<span className="flex shrink-0 items-center gap-2">
							{row.running && !row.pendingApprovals ? "Replying" : null}
							<UnreadBadge
								count={unread?.get(row.id) ?? 0}
								label="unread messages"
							/>
							<time dateTime={lastMessage(row)}>
								{relativeTime(lastMessage(row))}
							</time>
						</span>
					</Button>
				))}
				{files.isError ? (
					<Button
						size="sm"
						variant="ghost"
						onClick={() => void files.refetch()}
					>
						Retry loading file changes
					</Button>
				) : files.isPending ? (
					<Text role="caption" tone="secondary">
						Loading file changes…
					</Text>
				) : files.data.items.length ? (
					<ul className="grid gap-1 pl-4">
						{files.data.items.map((item) => (
							<li key={item.id} className="wrap-anywhere">
								<Link href={`/outputs/${encodeURIComponent(item.entityId)}`}>
									{sanitizeUntrustedText(item.title || "File changed")}
								</Link>{" "}
								·{" "}
								<time dateTime={item.occurredAt}>
									{relativeTime(item.occurredAt)}
								</time>
							</li>
						))}
					</ul>
				) : (
					<Text role="caption" tone="secondary">
						{recent.length
							? "No recent file changes."
							: "No recent chats or file changes."}
					</Text>
				)}
			</section>
		</>
	);
}
