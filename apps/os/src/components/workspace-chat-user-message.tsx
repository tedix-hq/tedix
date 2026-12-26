import { absoluteTime, relativeTime } from "@/lib/time";
import { PencilSimple } from "@phosphor-icons/react";
import {
	useId,
	useLayoutEffect,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { ChatMarkdown } from "@/components/chat-markdown";
import { Button } from "@/components/kumo/button";
import { MessageCopyButton } from "./workspace-chat-step-detail";
export function UserBubble({
	text,
	sentAt,
	onEdit,
	actions,
	children,
}: {
	text: string;
	sentAt?: number;
	/** Puts this message back in the composer to change and resend. */
	onEdit?: (() => void) | null;
	actions?: ReactNode;
	children?: ReactNode;
}) {
	const time =
		sentAt !== undefined && Number.isFinite(sentAt)
			? new Date(sentAt).toISOString()
			: null;
	const bodyId = useId();
	const content = useRef<HTMLDivElement>(null);
	const [tallEnough, setTallEnough] = useState(false);
	const [expanded, setExpanded] = useState(false);
	useLayoutEffect(() => {
		const node = content.current;
		if (!node) return;
		const measure = () => {
			const rem =
				Number.parseFloat(
					getComputedStyle(document.documentElement).fontSize,
				) || 16;
			// A fold must hide at least as much as its 11rem preview shows.
			setTallEnough(node.offsetHeight >= 2 * 11 * rem);
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, []);
	if (!text && !children) return null;
	return (
		<div className="workspace-chat-user">
			<div className="chat-user-bubble bg-kumo-fill">
				<div
					id={bodyId}
					className={
						tallEnough && !expanded ? "workspace-chat-user-folded" : undefined
					}
				>
					<div ref={content}>
						<ChatMarkdown content={text} preserveLineBreaks />
					</div>
				</div>
				{tallEnough ? (
					<div className="workspace-chat-user-fold-control">
						<Button
							aria-controls={bodyId}
							aria-expanded={expanded}
							onClick={() => setExpanded((value) => !value)}
							size="xs"
							type="button"
							variant="ghost"
						>
							{expanded ? "Show less" : "Show more"}
						</Button>
					</div>
				) : null}
				{children}
			</div>
			{sentAt !== undefined && text ? (
				<div className="workspace-chat-message-actions workspace-chat-user-actions">
					{time ? (
						<time
							className="type-tedix-label text-kumo-subtle tabular-nums"
							dateTime={time}
							title={absoluteTime(time)}
						>
							{relativeTime(time)}
						</time>
					) : null}
					{actions}
					<MessageCopyButton text={text} label="Copy message" />
					{onEdit ? (
						<Button
							aria-label="Edit message"
							icon={<PencilSimple size={16} />}
							onClick={onEdit}
							size="icon-sm"
							title="Edit message"
							variant="ghost"
						/>
					) : null}
				</div>
			) : null}
		</div>
	);
}
