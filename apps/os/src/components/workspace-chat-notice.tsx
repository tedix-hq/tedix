import { ChatReplyDetails } from "@/components/chat-reply-details";
import { Link } from "@/components/kumo/link";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { resolveChatMarkdownHref } from "./chat-markdown-links";

/**
 * A notice Tedix wrote itself: its words exactly as recorded, never parsed as
 * Markdown, then what the person can open, then the closed details.
 */
export function WorkspaceChatNotice({ turn }: { turn: ChatTurn }) {
	const links = [
		...(turn.noticeLinks ?? []),
		...(turn.noticeWorkItemId
			? [
					{
						label: "Open Work Item",
						href: `/work/items/${encodeURIComponent(turn.noticeWorkItemId)}`,
					},
				]
			: []),
	].filter(({ href }) => resolveChatMarkdownHref(href)?.external === false);
	return (
		<>
			<p>
				{turn.reply}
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
		</>
	);
}
