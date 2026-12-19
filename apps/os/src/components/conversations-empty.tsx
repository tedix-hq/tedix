import { ChatCircle } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";

export function ConversationsEmpty({
	title = "No conversations yet",
	description = "Send your first message to start a conversation.",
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
				<EmptyDescription>{description}</EmptyDescription>
			</EmptyHeader>
			{children}
		</Empty>
	);
}
