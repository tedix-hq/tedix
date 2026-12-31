import { Ghost } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { WithTooltip } from "@/components/kumo/tooltip";

import { germanCopy } from "@/shared/os-copy-de";

const memoryLabel = () =>
	germanCopy("Chat without memory", "Chat ohne Gedächtnis");

/** Beside the message box of a new chat. */
export function ChatWithoutMemoryToggle({
	on,
	onChange,
}: {
	on: boolean;
	onChange: (on: boolean) => void;
}) {
	return (
		<WithTooltip
			label={on ? `${memoryLabel()}: ${germanCopy("on", "an")}` : memoryLabel()}
		>
			<Button
				aria-label={memoryLabel()}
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
				<strong>{memoryLabel()}.</strong>{" "}
				{germanCopy(
					"Tedix uses nothing it remembers here and remembers nothing from this chat. It stays in your chat list.",
					"Tedix verwendet hier keine Erinnerungen und merkt sich nichts aus diesem Chat. Der Chat bleibt in deiner Liste.",
				)}
			</Text>
			{onTurnOff ? (
				<Button onClick={onTurnOff} size="xs" type="button" variant="ghost">
					{germanCopy("Turn off", "Ausschalten")}
				</Button>
			) : null}
		</div>
	);
}
