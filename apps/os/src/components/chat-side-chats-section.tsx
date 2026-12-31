import { ChatCircleDots, Plus } from "@phosphor-icons/react";
import { useContext } from "react";
import { ChatDetailsSection } from "@/components/chat-details";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { germanCopy } from "@/shared/os-copy-de";
import { ChatReadingContext } from "./chat-reading-context";

/** The side chats of the open chat; one opens in the side panel. */
export function ChatSideChatsSection() {
	const sideChats = useContext(ChatReadingContext)?.sideChats;
	if (!sideChats) return null;
	return (
		<ChatDetailsSection
			title={germanCopy("Side chats", "Nebenchats")}
			action={
				sideChats.onNew ? (
					<Button
						aria-label={germanCopy("New side chat", "Neuer Nebenchat")}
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
								<span className="truncate">
									{item.title || germanCopy("Side chat", "Nebenchat")}
								</span>
							</Button>
							<Badge variant={item.running ? "secondary" : "outline"}>
								{item.running
									? germanCopy("Running", "Läuft")
									: germanCopy("Done", "Fertig")}
							</Badge>
						</li>
					))}
				</ul>
			) : null}
		</ChatDetailsSection>
	);
}
