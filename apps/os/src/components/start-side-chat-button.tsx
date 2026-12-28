import { ChatCircleDots } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";

export type StartSideChat = (
	text: string,
	appendToParent: (text: string) => boolean,
	/** `ask`: the text is a question to send, not a passage to discuss. */
	options?: { ask: true },
) => void;

export function StartSideChatButton({ onClick }: { onClick: () => void }) {
	return (
		<Button
			onClick={onClick}
			size="icon-sm"
			title="Start side chat"
			variant="ghost"
			icon={<ChatCircleDots aria-hidden />}
		/>
	);
}
