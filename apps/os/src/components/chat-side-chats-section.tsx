import { ChatCircleDots, Plus } from "@phosphor-icons/react";
import { useContext } from "react";
import { ChatDetailsSection } from "@/components/chat-details";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ChatReadingContext } from "./chat-reading-context";

/** The side chats of the open chat; one opens in the side panel. */
export function ChatSideChatsSection() {
	const sideChats = useContext(ChatReadingContext)?.sideChats;
	if (!sideChats) return null;
	return (
		<ChatDetailsSection
			title="Side chats"
			empty="Ask something on the side without interrupting this chat."
			action={
				sideChats.onNew ? (
					<Button
						aria-label="New side chat"
						icon={<Plus aria-hidden />}
						onClick={sideChats.onNew}
						size="icon-sm"
						variant="ghost"
					/>
				) : null
			}
		>
			{sideChats.items.length ? (
				<ul className="m-0 grid list-none gap-0.5 p-0">
					{sideChats.items.map((item) => (
						<li key={item.id} className="flex min-w-0 items-center gap-2">
							<Button
								className="min-w-0 flex-1 justify-start"
								icon={<ChatCircleDots aria-hidden className="shrink-0" />}
								onClick={() => sideChats.show(item.id)}
								size="sm"
								variant="ghost"
							>
								<span className="truncate">{item.title || "Side chat"}</span>
							</Button>
							<Badge variant={item.running ? "secondary" : "outline"}>
								{item.running ? "Running" : "Done"}
							</Badge>
						</li>
					))}
				</ul>
			) : null}
		</ChatDetailsSection>
	);
}
