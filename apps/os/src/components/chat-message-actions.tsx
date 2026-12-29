import { ArrowClockwise } from "@phosphor-icons/react";
import { ChatExecutionDetailsButton } from "@/components/chat-execution-sheet";
import { Button } from "@/components/kumo/button";
import { MessageCopyButton } from "@/components/workspace-chat-step-detail";
import { cn } from "@/lib/utils";

export function ChatMessageActions({
	content,
	runId,
	latest = false,
	onRegenerate,
	regenerateDisabled = false,
}: {
	onRegenerate?: () => void;
	regenerateDisabled?: boolean;
	content: string;
	runId?: string | null;
	latest?: boolean;
}) {
	return (
		<span
			data-slot="chat-message-actions"
			className={cn(
				"inline-flex items-center gap-2 transition-opacity focus-within:opacity-100 group-hover/message:opacity-100 coarse:opacity-100 motion-reduce:transition-none",
				latest ? "opacity-100" : "opacity-0",
			)}
		>
			{content ? <MessageCopyButton formatted text={content} /> : null}
			{onRegenerate ? (
				<Button
					aria-label="Try again"
					disabled={regenerateDisabled}
					icon={<ArrowClockwise size={16} />}
					onClick={onRegenerate}
					size="icon-sm"
					title="Send your message again"
					variant="ghost"
				/>
			) : null}
			{runId ? <ChatExecutionDetailsButton runId={runId} /> : null}
		</span>
	);
}
