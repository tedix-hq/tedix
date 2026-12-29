import { Ghost } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { WithTooltip } from "@/components/kumo/tooltip";

const LABEL = "Chat without memory";

/** Beside the message box of a new chat. */
export function ChatWithoutMemoryToggle({
	on,
	onChange,
}: {
	on: boolean;
	onChange: (on: boolean) => void;
}) {
	return (
		<WithTooltip label={on ? `${LABEL}: on` : LABEL}>
			<Button
				aria-label={LABEL}
				aria-pressed={on}
				className={on ? undefined : "text-kumo-subtle"}
				icon={<Ghost aria-hidden size={16} weight={on ? "fill" : "regular"} />}
				onClick={() => onChange(!on)}
				size="icon-sm"
				type="button"
				variant={on ? "secondary" : "ghost"}
			/>
		</WithTooltip>
	);
}

/** Above the message of a new chat, and at the top of the chat it starts. */
export function ChatWithoutMemoryNote({
	onTurnOff,
}: {
	onTurnOff?: () => void;
}) {
	return (
		<div
			className="flex items-start gap-2 px-1"
			data-testid="chat-without-memory"
			role="note"
		>
			<Ghost aria-hidden className="mt-0.5 shrink-0" size={16} />
			<Text
				as="p"
				role="caption"
				tone="secondary"
				className="m-0 min-w-0 flex-1"
			>
				<strong>{LABEL}.</strong> Tedix uses nothing it remembers here and
				remembers nothing from this chat. It stays in your chat list.
			</Text>
			{onTurnOff ? (
				<Button onClick={onTurnOff} size="xs" type="button" variant="ghost">
					Turn off
				</Button>
			) : null}
		</div>
	);
}
