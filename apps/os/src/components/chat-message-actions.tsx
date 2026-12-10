import { ArrowClockwise, Check, Copy } from "@phosphor-icons/react";
import { ChatExecutionDetailsButton } from "@/components/chat-execution-sheet";
import { Button } from "@/components/kumo/button";
import { toast } from "@/components/kumo/toast";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { useCopyText } from "@/hooks/use-copy-text";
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
	const { copied, copy } = useCopyText();
	return (
		<span
			data-slot="chat-message-actions"
			className={cn(
				"inline-flex items-center gap-2 transition-opacity focus-within:opacity-100 group-hover/message:opacity-100 coarse:opacity-100 motion-reduce:transition-none",
				latest ? "opacity-100" : "opacity-0",
			)}
		>
			{content ? (
				<Tooltip>
					<TooltipTrigger
						render={
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label={copied ? "Copied" : "Copy"}
								onClick={async () => {
									if (await copy(content)) toast.success("Copied");
									else toast.error("Could not copy response");
								}}
								icon={copied ? <Check size={16} /> : <Copy size={16} />}
							/>
						}
					/>
					<TooltipContent>{copied ? "Copied" : "Copy"}</TooltipContent>
				</Tooltip>
			) : null}
			{onRegenerate ? (
				<Tooltip>
					<TooltipTrigger
						render={
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label="Regenerate"
								disabled={regenerateDisabled}
								onClick={onRegenerate}
								icon={<ArrowClockwise size={16} />}
							/>
						}
					/>
					<TooltipContent>Regenerate</TooltipContent>
				</Tooltip>
			) : null}
			{runId ? <ChatExecutionDetailsButton runId={runId} /> : null}
		</span>
	);
}
