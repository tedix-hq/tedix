import { useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { ChatText, Info, ListPlus } from "@phosphor-icons/react";
import type { ActivityFeedItem } from "@tedix/api-contract/schemas/os-activity-feed";
import type { FocusItem } from "@tedix/api-contract/utils/focus-feed";
import { FeedCardDiscussion } from "./focus-feed-card-discussion";
import { FocusRowActions, type FocusRowAction } from "./focus-row-actions";
import { InternalDecisionUndo } from "./internal-decision-undo";
import { Button } from "./kumo/button";
import { Textarea } from "./kumo/textarea";

export type FeedCardReaction = (
	item: ActivityFeedItem,
	reaction: "more" | "mute" | "comment" | "why" | "ignore" | "ask",
	text?: string,
) => Promise<boolean>;

export function FeedCardFeedback({
	item,
	busy,
	onReact,
}: {
	item: FocusItem;
	busy: boolean;
	onReact: FeedCardReaction;
}) {
	const [correctionSaved, setCorrectionSaved] = useState(false);
	return (
		<>
			{item.autonomyFeedback && (
				<Button
					size="sm"
					variant="ghost"
					disabled={busy || correctionSaved}
					onClick={async () => {
						if (await onReact(item, "ask")) setCorrectionSaved(true);
					}}
				>
					{correctionSaved ? "I'll ask next time" : "This should have asked me"}
				</Button>
			)}
			{item.internalDecisionUndo && (
				<InternalDecisionUndo
					key={`${item.internalDecisionUndo.requestId}:${item.internalDecisionUndo.expectedRevision}`}
					target={item.internalDecisionUndo}
					disabled={busy}
				/>
			)}
		</>
	);
}

export function FeedCardActions({
	item,
	headline,
	busy,
	article,
	rowActions,
	onReact,
	onWork,
	onOpenDiscussion,
	onWhy,
	children,
}: {
	item: FocusItem;
	headline: string;
	busy: boolean;
	article: RefObject<HTMLElement | null>;
	rowActions: FocusRowAction[];
	onReact: FeedCardReaction;
	onWork: (item: ActivityFeedItem) => Promise<void>;
	onOpenDiscussion?: () => void;
	onWhy: () => void;
	children: ReactNode;
}) {
	const commentId = `${useId()}-note`;
	const commentTrigger = useRef<HTMLButtonElement>(null);
	const [discussionTrigger, setDiscussionTrigger] =
		useState<HTMLButtonElement | null>(null);
	const [discussion, setDiscussion] = useState(false);
	const [comment, setComment] = useState(false);
	const [text, setText] = useState("");
	const closeComment = () => {
		setComment(false);
		const trigger = commentTrigger.current;
		trigger?.focus();
		// A viewport change can hide the desktop trigger while a note is open.
		if (document.activeElement !== trigger)
			article.current
				?.querySelector<HTMLButtonElement>('[aria-label="More actions"]')
				?.focus();
	};

	return (
		<>
			<div className="ft-post-actions flex flex-wrap items-center gap-2">
				{item.workItemId && (
					<Button
						size="sm"
						variant="ghost"
						aria-expanded={discussion}
						aria-haspopup="dialog"
						onClick={(event) => {
							setDiscussionTrigger(event.currentTarget);
							onOpenDiscussion?.();
							setDiscussion(true);
						}}
					>
						<ChatText size={16} aria-hidden />
						Comments
					</Button>
				)}
				<FocusRowActions
					actions={[
						// The first two row reactions stay one click away beside Comment.
						...rowActions.slice(0, 2),
						{
							label: "Private note",
							Icon: ChatText,
							expanded: comment,
							controls: commentId,
							onClick: (trigger) => {
								commentTrigger.current = trigger;
								if (comment) closeComment();
								else setComment(true);
							},
						},
						...rowActions.slice(2),
						{
							label: "Why this update",
							Icon: Info,
							onClick: onWhy,
						},
						...(item.projectId
							? [
									{
										label: "Turn into Work",
										Icon: ListPlus,
										disabled: busy,
										onClick: () => void onWork(item),
									},
								]
							: []),
					]}
				/>
			</div>
			{discussionTrigger && item.workItemId && (
				<FeedCardDiscussion
					key={item.workItemId}
					itemId={item.workItemId}
					headline={headline}
					open={discussion}
					onOpenChange={setDiscussion}
					trigger={discussionTrigger}
				/>
			)}
			{children}
			<div
				id={commentId}
				role="region"
				aria-label="Private note"
				hidden={!comment}
			>
				{comment && (
					<div className="grid gap-2">
						<Textarea
							aria-label="Private note"
							value={text}
							onChange={(e) => setText(e.target.value)}
							maxLength={4000}
						/>
						<Button
							disabled={busy || !text.trim()}
							onClick={() =>
								void onReact(item, "comment", text.trim()).then((ok) => {
									if (ok) {
										setText("");
										closeComment();
									}
								})
							}
						>
							Save note
						</Button>
						<Button variant="ghost" onClick={closeComment}>
							Close note
						</Button>
					</div>
				)}
			</div>
		</>
	);
}
