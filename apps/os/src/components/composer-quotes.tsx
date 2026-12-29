import { Quotes, X } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { Textarea } from "@/components/kumo/textarea";
import { WithTooltip } from "@/components/kumo/tooltip";
import type { useChatQuotes } from "@/lib/chat-quotes";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** The quotes that go out with the message, above the message box. */
export function ComposerQuotes({
	quotes,
	disabled,
	onRemoved,
}: {
	quotes: ReturnType<typeof useChatQuotes>;
	disabled: boolean;
	onRemoved: () => void;
}) {
	if (!quotes.quotes.length) return null;
	return (
		<ul
			aria-label="Quotes added to this message"
			className="workspace-chat-composer-files"
		>
			{quotes.quotes.map((quote) => (
				<li key={quote.id}>
					<Quotes aria-hidden size={14} />
					<PopoverRoot>
						<PopoverTrigger
							render={
								<Button
									type="button"
									size="sm"
									variant="ghost"
									className="min-w-0 max-w-96 shrink! px-1"
									aria-label={`Quote: ${oneLine(`${quote.text} ${quote.comment}`).slice(0, 200)}`}
									title="Show the quote and its comment"
								/>
							}
						>
							<span className="truncate">
								<span className="text-kumo-subtle">
									{oneLine(quote.text).slice(0, 200)}
								</span>
								{quote.comment.trim()
									? ` · ${oneLine(quote.comment).slice(0, 200)}`
									: null}
							</span>
						</PopoverTrigger>
						<PopoverContent
							align="start"
							side="top"
							className="grid w-80 max-w-[calc(100vw-1rem)] gap-2 p-3"
						>
							<PopoverTitle className="sr-only">Quote</PopoverTitle>
							<blockquote className="m-0 max-h-48 overflow-y-auto whitespace-pre-wrap border-l-2 border-kumo-line pl-2 text-kumo-subtle wrap-anywhere type-tedix-label">
								{quote.text}
							</blockquote>
							<Textarea
								aria-label="Your comment"
								disabled={disabled}
								onChange={(event) =>
									quotes.comment(quote.id, event.target.value)
								}
								placeholder="Your comment"
								rows={2}
								value={quote.comment}
							/>
						</PopoverContent>
					</PopoverRoot>
					<WithTooltip label="Remove">
						<Button
							type="button"
							size="icon-sm"
							variant="ghost"
							aria-label={`Remove quote: ${oneLine(quote.text).slice(0, 60)}`}
							disabled={disabled}
							onClick={() => {
								quotes.remove(quote.id);
								onRemoved();
							}}
						>
							<X aria-hidden size={12} />
						</Button>
					</WithTooltip>
				</li>
			))}
		</ul>
	);
}
