import { SidebarSimple } from "@phosphor-icons/react";
import { useContext } from "react";
import { Button } from "@/components/kumo/button";
import { isPoppedOutWindow } from "@/lib/desktop-pop-out";
import { useMediaQuery } from "@/lib/use-media-query";
import { germanCopy } from "@/shared/os-copy-de";
import { ChatReadingContext } from "./chat-reading-context";

export function ChatSidebarToggle({ onClick }: { onClick: () => void }) {
	const reading = useContext(ChatReadingContext);
	const desktop = useMediaQuery("(min-width: 768px)");
	// A chat's own window stays on that chat.
	if (!reading || isPoppedOutWindow()) return null;
	return (
		<Button
			aria-controls="chat-conversation-directory"
			aria-expanded={desktop && reading.desktopSidebarOpen}
			onClick={onClick}
			variant="ghost"
			size="icon-sm"
			aria-label={
				desktop
					? germanCopy("Toggle chat list", "Chatliste ein- oder ausblenden")
					: "Chats"
			}
		>
			<SidebarSimple aria-hidden />
		</Button>
	);
}
