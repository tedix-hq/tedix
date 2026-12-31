import { LIVE_QUERY_META } from "@/lib/live-meta";
import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import { relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { germanCopy } from "@/shared/os-copy-de";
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
	const groupLabels: Record<keyof typeof groups, string> = {
		"Needs your decision": germanCopy(
			"Needs your decision",
			"Wartet auf deine Entscheidung",
		),
		"In progress": germanCopy("In progress", "In Bearbeitung"),
		"Done and checked": germanCopy("Done and checked", "Erledigt und geprüft"),
		"Other tasks": germanCopy("Other tasks", "Weitere Aufgaben"),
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
						card.landed && germanCopy("Change saved", "Änderung gespeichert"),
						card.deployment === "deployed"
							? germanCopy("Released", "Veröffentlicht")
							: card.deployment === "failed"
								? germanCopy(
										"Release failed",
										"Veröffentlichung fehlgeschlagen",
									)
								: card.deployment === "not_deployed"
									? germanCopy("Not released yet", "Noch nicht veröffentlicht")
									: germanCopy(
											"Release status unknown",
											"Veröffentlichungsstatus unbekannt",
										),
						germanCopy("Not checked live", "Nicht im Live-System geprüft"),
					]
						.filter(Boolean)
						.join(" · ")}
				</Text>
			)}
		</div>
	);
	const waiting = germanCopy("Waiting for you", "Wartet auf dich");
	const recentLabel = germanCopy("Recently updated", "Kürzlich aktualisiert");
	const untitledChat = germanCopy("Untitled chat", "Chat ohne Titel");
	return (
		<>
			<section className="grid gap-1" aria-label={waiting}>
				<Text as="h3" role="label">
					{waiting}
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
								{sanitizeUntrustedText(row.title || untitledChat)}
							</span>
							<span className="shrink-0">
								{germanCopy(
									`${row.pendingApprovals} to review`,
									`${row.pendingApprovals} zu prüfen`,
								)}
							</span>
						</Button>
					))
				) : (
					<Text role="caption" tone="secondary">
						{germanCopy(
							"Nothing is waiting for you.",
							"Hier wartet nichts auf dich.",
						)}
					</Text>
				)}
			</section>
			{conversationId && (
				<section
					className="grid gap-2"
					aria-label={germanCopy(
						"Tasks from this chat",
						"Aufgaben aus diesem Chat",
					)}
				>
					{catchingUp ? (
						<Text role="caption" tone="secondary">
							{germanCopy("Loading tasks…", "Aufgaben werden geladen …")}
						</Text>
					) : !work.length ? (
						<Text role="caption" tone="secondary">
							{germanCopy(
								"No tasks were started from this chat.",
								"Aus diesem Chat wurden keine Aufgaben gestartet.",
							)}
						</Text>
					) : (
						(Object.keys(groups) as (keyof typeof groups)[]).map((group) => {
							const cards = groups[group];
							const label = groupLabels[group];
							return cards.length ? (
								<section key={group} aria-label={label} className="grid gap-2">
									<Text as="h3" role="label">
										{label} ({cards.length})
									</Text>
									{cards.slice(0, PREVIEW_LIMIT).map(renderCard)}
									{cards.length > PREVIEW_LIMIT && (
										<details>
											<summary>
												{germanCopy(
													`Show ${cards.length - PREVIEW_LIMIT} more`,
													`${cards.length - PREVIEW_LIMIT} weitere anzeigen`,
												)}
											</summary>
											<div className="mt-2 grid gap-2">
												{cards.slice(PREVIEW_LIMIT).map(renderCard)}
											</div>
										</details>
									)}
								</section>
							) : null;
						})
					)}
					{hasEarlier && loadEarlier && (
						<Button size="sm" variant="ghost" onClick={loadEarlier}>
							{germanCopy(
								"Look for tasks in earlier messages",
								"In älteren Nachrichten nach Aufgaben suchen",
							)}
						</Button>
					)}
				</section>
			)}
			<section className="grid gap-1" aria-label={recentLabel}>
				<Text as="h3" role="label">
					{recentLabel}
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
							{sanitizeUntrustedText(row.title || untitledChat)}
						</span>
						<span className="flex shrink-0 items-center gap-2">
							{row.running && !row.pendingApprovals
								? germanCopy("Replying", "Antwortet")
								: null}
							<UnreadBadge
								count={unread?.get(row.id) ?? 0}
								label={germanCopy("unread messages", "ungelesene Nachrichten")}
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
						{germanCopy(
							"Could not load files. Try again",
							"Dateien konnten nicht geladen werden. Erneut versuchen",
						)}
					</Button>
				) : files.isPending ? (
					<Text role="caption" tone="secondary">
						{germanCopy("Loading files…", "Dateien werden geladen …")}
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
									{sanitizeUntrustedText(
										item.title ||
											germanCopy("Untitled file", "Datei ohne Titel"),
									)}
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
							? germanCopy(
									"No files changed recently.",
									"Kürzlich wurden keine Dateien geändert.",
								)
							: germanCopy(
									"No chats or files changed recently.",
									"Kürzlich wurden keine Chats oder Dateien geändert.",
								)}
					</Text>
				)}
			</section>
		</>
	);
}
