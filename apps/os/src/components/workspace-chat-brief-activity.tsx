import { LIVE_QUERY_META } from "@/lib/live-meta";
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
		meta: LIVE_QUERY_META,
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
	const groups = {
		"Needs your decision": [] as typeof work,
		"In progress": [] as typeof work,
		"Done and checked": [] as typeof work,
		"Other tasks": [] as typeof work,
	};
	for (const card of work) {
		const status =
			card.status?.workItemId === card.workItemId ? card.status : undefined;
		if (
			card.disposition === "accepted" &&
			(card.waiting ||
				status?.reason === "waiting_on_user" ||
				card.attempt?.outcome === "waiting_on_user")
		)
			groups["Needs your decision"].push(card);
		else if (
			card.disposition === "accepted" &&
			(status
				? status.state === "running" || status.state === "preparing"
				: card.attempt?.state === "running" && !card.attempt.outcome)
		)
			groups["In progress"].push(card);
		else if (
			card.disposition === "completed" &&
			card.check === "pass" &&
			card.deployment !== "failed"
		)
			groups["Done and checked"].push(card);
		else groups["Other tasks"].push(card);
	}
	const renderCard = (card: (typeof work)[number]) => (
		<div key={card.workItemId} className="grid gap-1">
			<LinkedWorkCard card={card} />
			{(card.landed || card.deployment) && (
				<Text role="caption" tone="secondary">
					{[
						card.landed && "Change saved",
						card.deployment === "deployed"
							? "Released"
							: card.deployment === "failed"
								? "Release failed"
								: card.deployment === "not_deployed"
									? "Not released yet"
									: "Release status unknown",
						"Not checked live",
					]
						.filter(Boolean)
						.join(" · ")}
				</Text>
			)}
		</div>
	);
	return (
		<>
			<section className="grid gap-1" aria-label="Waiting for you">
				<Text as="h3" role="label">
					Waiting for you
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
								{sanitizeUntrustedText(row.title || "Untitled chat")}
							</span>
							<span className="shrink-0">{row.pendingApprovals} to review</span>
						</Button>
					))
				) : (
					<Text role="caption" tone="secondary">
						Nothing is waiting for you.
					</Text>
				)}
			</section>
			{conversationId && (
				<section className="grid gap-2" aria-label="Tasks from this chat">
					{catchingUp ? (
						<Text role="caption" tone="secondary">
							Loading tasks…
						</Text>
					) : !work.length ? (
						<Text role="caption" tone="secondary">
							No tasks were started from this chat.
						</Text>
					) : (
						Object.entries(groups).map(([label, cards]) =>
							cards.length ? (
								<section key={label} aria-label={label} className="grid gap-2">
									<Text as="h3" role="label">
										{label} ({cards.length})
									</Text>
									{cards.slice(0, PREVIEW_LIMIT).map(renderCard)}
									{cards.length > PREVIEW_LIMIT && (
										<details>
											<summary>
												Show {cards.length - PREVIEW_LIMIT} more
											</summary>
											<div className="mt-2 grid gap-2">
												{cards.slice(PREVIEW_LIMIT).map(renderCard)}
											</div>
										</details>
									)}
								</section>
							) : null,
						)
					)}
					{hasEarlier && loadEarlier && (
						<Button size="sm" variant="ghost" onClick={loadEarlier}>
							Look for tasks in earlier messages
						</Button>
					)}
				</section>
			)}
			<section className="grid gap-1" aria-label="Recently updated">
				<Text as="h3" role="label">
					Recently updated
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
							{sanitizeUntrustedText(row.title || "Untitled chat")}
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
						Could not load files. Try again
					</Button>
				) : files.isPending ? (
					<Text role="caption" tone="secondary">
						Loading files…
					</Text>
				) : files.data.items.length ? (
					<ul className="grid">
						{files.data.items.map((item) => (
							<li
								key={item.id}
								className="flex min-h-7 items-center justify-between gap-3 px-2.5"
							>
								<Link
									className="min-w-0 truncate"
									href={`/outputs/${encodeURIComponent(item.entityId)}`}
								>
									{sanitizeUntrustedText(item.title || "Untitled file")}
								</Link>
								<Text role="caption" tone="secondary" className="shrink-0">
									<time dateTime={item.occurredAt}>
										{relativeTime(item.occurredAt)}
									</time>
								</Text>
							</li>
						))}
					</ul>
				) : (
					<Text role="caption" tone="secondary">
						{recent.length
							? "No files changed recently."
							: "No chats or files changed recently."}
					</Text>
				)}
			</section>
		</>
	);
}
