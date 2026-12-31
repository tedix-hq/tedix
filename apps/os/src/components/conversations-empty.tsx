import { ChatCircle } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { isLocalAiUnavailable } from "@/lib/local-inference";

export function ConversationsEmpty({
	title = "No chats yet",
	// Nothing can answer with AI off on this Mac, so do not ask for a message.
	description = isLocalAiUnavailable()
		? undefined
		: "Send your first message to start a chat.",
	children,
}: {
	title?: string;
	description?: string;
	children?: ReactNode;
}) {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<ChatCircle size={20} />
				</EmptyMedia>
				<EmptyTitle>{title}</EmptyTitle>
				{description ? (
					<EmptyDescription>{description}</EmptyDescription>
				) : null}
			</EmptyHeader>
			{children}
		</Empty>
	);
}
