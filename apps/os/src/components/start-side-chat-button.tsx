import { ChatCircleDots } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";

export type StartSideChat = (
	text: string,
	appendToParent: (text: string) => boolean,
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
