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
import "./workspace-chat.css";
import { MessageCopyButton } from "./workspace-chat-step-detail";
/**
 * A sent message, the same in workspace chat and Home chat: the bubble, its
 * files under it, then the time and actions, shown on hover.
 */
export function UserBubble({
	text,
	sentAt,
	onEdit,
	editLabel = "Edit message",
	actions,
	header,
	children,
	files,
	status,
	queued = false,
}: {
	text: string;
	sentAt?: number;
	/** Puts this message back in the composer to change and resend. */
	onEdit?: (() => void) | null;
	editLabel?: string;
	actions?: ReactNode;
	/** In the bubble, above and below the text. */
	header?: ReactNode;
	children?: ReactNode;
	/** Sent files, under the bubble. */
	files?: ReactNode;
	/** Sending, failed or canceled: it keeps the time row on screen. */
	status?: ReactNode;
	/** The agent has not read this message yet. */
	queued?: boolean;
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
	}, [text, queued]);
	const bubble = Boolean(text || header || children);
	if (!bubble && !files && !status) return null;
	return (
		<div className="workspace-chat-user">
			{bubble ? (
				<div
					className={
						queued
							? "chat-user-bubble workspace-chat-queued-bubble"
							: "chat-user-bubble bg-kumo-fill"
					}
				>
					{header}
					<div
						id={bodyId}
						className={
							tallEnough && !expanded ? "workspace-chat-user-folded" : undefined
						}
					>
						<div ref={content}>
							{text ? <ChatMarkdown content={text} preserveLineBreaks /> : null}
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
			) : null}
			{files}
			{sentAt !== undefined || status || actions ? (
				<div
					className="workspace-chat-message-actions workspace-chat-user-actions"
					data-status={status ? true : undefined}
				>
					{time ? (
						<time
							className="type-tedix-label text-kumo-subtle tabular-nums"
							dateTime={time}
							title={absoluteTime(time)}
						>
							{relativeTime(time)}
						</time>
					) : null}
					{status}
					{actions}
					{text && sentAt !== undefined ? (
						<MessageCopyButton text={text} label="Copy message" />
					) : null}
					{onEdit ? (
						<Button
							aria-label={editLabel}
							icon={<PencilSimple size={16} />}
							onClick={onEdit}
							size="icon-sm"
							title={editLabel}
							variant="ghost"
						/>
					) : null}
				</div>
			) : null}
		</div>
	);
}
