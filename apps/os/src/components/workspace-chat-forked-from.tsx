import { Button } from "@/components/kumo/button";

/** Under the reply a chat was forked at: the way back to its source. */
export function ForkedFromMarker({
	conversationId,
	title,
	onOpen,
}: {
	conversationId: string;
	title: string;
	onOpen?: (conversationId: string) => void;
}) {
	return (
		<div
			className="workspace-chat-summarised"
			data-testid="workspace-chat-forked-from"
			role="note"
		>
			{onOpen ? (
				<Button
					onClick={() => onOpen(conversationId)}
					size="xs"
					variant="ghost"
				>
					Forked from {title}
				</Button>
			) : (
				<span>Forked from {title}</span>
			)}
		</div>
	);
}
