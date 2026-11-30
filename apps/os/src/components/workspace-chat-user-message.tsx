import { ChatMarkdown } from "@/components/chat-markdown";
import { Button } from "@/components/kumo/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import {
	formatDayAwareTimestamp,
	MessageCopyButton,
} from "./workspace-chat-step-detail";

export function UserBubble({
	text,
	sentAt,
}: {
	text: string;
	sentAt?: number;
}) {
	const time = sentAt === undefined ? null : formatDayAwareTimestamp(sentAt);
	return (
		<div className="workspace-chat-user">
			<div className="chat-user-bubble bg-kumo-fill">
				<ChatMarkdown content={text} preserveLineBreaks />
			</div>
			{sentAt !== undefined ? (
				<div className="workspace-chat-message-actions workspace-chat-user-actions">
					{time ? (
						<Tooltip>
							<TooltipTrigger render={<Button size="xs" variant="ghost" />}>
								{time}
							</TooltipTrigger>
							<TooltipContent align="end" side="bottom">
								{new Date(sentAt).toLocaleString(undefined, {
									dateStyle: "full",
									timeStyle: "short",
								})}
							</TooltipContent>
						</Tooltip>
					) : null}
					<MessageCopyButton text={text} label="Copy message" />
				</div>
			) : null}
		</div>
	);
}
