import { ChatReplyDetails } from "@/components/chat-reply-details";
import { Link } from "@/components/kumo/link";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { Text } from "@/components/kumo/text";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { resolveChatMarkdownHref } from "./chat-markdown-links";
import { latestLinkedWork } from "./workspace-chat-linked-work";
import { formatDayAwareTimestamp } from "./workspace-chat-step-detail";

/**
 * A chat keeps every notice as posted, but Work moves on: a question gets its
 * answer and the result passes its Check. Show what the last notice about each
 * Work Item says now, with its first words as an earlier update.
 */
export function withCurrentWorkNotices(
	turns: readonly ChatTurn[],
): readonly ChatTurn[] {
	const lastOf = new Map(
		turns
			.filter(isFollowNotice)
			.map((turn) => [turn.noticeWorkItemId, turn.turnId]),
	);
	if (!lastOf.size) return turns;
	const current = new Map(
		latestLinkedWork(turns).map((card) => [card.workItemId, card.notice]),
	);
	return turns.map((turn) => {
		if (!isFollowNotice(turn)) return turn;
		if (lastOf.get(turn.noticeWorkItemId) !== turn.turnId)
			return { ...turn, supersededNotice: true };
		const now = current.get(turn.noticeWorkItemId!);
		if (now?.turnId !== turn.turnId) return turn;
		return {
			...turn,
			reply: now.text,
			noticeLinks: now.links,
			noticeDetails: now.details,
			earlierNotice: turn.reply,
		};
	});
}

/** Only a follow's own notices; a reminder can be about Work as well. */
function isFollowNotice(turn: ChatTurn) {
	return Boolean(
		turn.plainNotice &&
		turn.noticeWorkItemId &&
		turn.turnId.startsWith("work-follow:"),
	);
}

/** What a notice said before its Work moved on. */
function EarlierNotice({ turn, text }: { turn: ChatTurn; text: string }) {
	return (
		<Text role="caption" tone="secondary" className="[overflow-wrap:anywhere]">
			Earlier update ·{" "}
			<time dateTime={turn.startedAt}>
				{formatDayAwareTimestamp(Date.parse(turn.startedAt))}
			</time>
			{" · "}
			{text}
		</Text>
	);
}

/**
 * A notice Tedix wrote itself: its words exactly as recorded, never parsed as
 * Markdown, then what the person can open, then the closed details.
 */
export function WorkspaceChatNotice({ turn }: { turn: ChatTurn }) {
	if (turn.supersededNotice)
		return <EarlierNotice turn={turn} text={turn.reply} />;
	const links = [
		...(turn.noticeLinks ?? []),
		...(turn.noticeWorkItemId
			? [
					{
						label: "Open task",
						href: `/work/items/${encodeURIComponent(turn.noticeWorkItemId)}`,
					},
				]
			: []),
	].filter(({ href }) => resolveChatMarkdownHref(href)?.external === false);
	return (
		<>
			{turn.commandSource ? (
				<Text
					as="span"
					role="caption"
					tone="secondary"
					className="mb-1 block [overflow-wrap:anywhere]"
				>
					{sanitizeUntrustedText(turn.commandSource)}
				</Text>
			) : null}
			<p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
				{sanitizeUntrustedText(turn.reply)}
				{links.map(({ label, href }, index) => (
					<span key={href}>
						{index ? " · " : " "}
						<Link href={href}>{label}</Link>
					</span>
				))}
			</p>
			{turn.noticeDetails?.length ? (
				<ChatReplyDetails>
					<ul className="m-0 grid list-none gap-1 p-0">
						{turn.noticeDetails.map((detail) => (
							<li key={detail}>{sanitizeUntrustedText(detail)}</li>
						))}
					</ul>
				</ChatReplyDetails>
			) : null}
			{turn.earlierNotice ? (
				<EarlierNotice turn={turn} text={turn.earlierNotice} />
			) : null}
		</>
	);
}
