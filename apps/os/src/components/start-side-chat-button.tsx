import { ChatCircleDots } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";

export interface StartSideChat {
	start(text: string, options?: { ask: true }): void;
	parentDraft: { current: ((text: string) => boolean) | null };
}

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
