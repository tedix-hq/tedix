import { useState } from "react";
import { WorkspaceChat } from "@/components/workspace-chat";
import {
	createWorkspaceChatClient,
	type SocketLike,
	type WorkspaceChatClientOptions,
} from "@/lib/workspace-chat-client";

/** The OS worker opens an inspector's chat socket read-only. */
function createInspectionChatClient(options: WorkspaceChatClientOptions) {
	return createWorkspaceChatClient({
		...options,
		createSocket: (url) => {
			const inspected = new URL(url);
			inspected.searchParams.set("inspect", "1");
			return new WebSocket(inspected.toString()) as unknown as SocketLike;
		},
	});
}

export function InspectedChat({ workspaceId }: { workspaceId: string }) {
	const [conversationId, setConversationId] = useState<string | null>(null);
	const [listOpen, setListOpen] = useState(true);
	return (
		<div className="h-[70vh] min-h-96">
			<WorkspaceChat
				workspaceId={workspaceId}
				conversationId={conversationId}
				listOpen={listOpen}
				onOpenList={() => setListOpen(true)}
				onSelectConversation={(id) => {
					setConversationId(id);
					setListOpen(id === null);
				}}
				viewOnly
				emptyText="Pick a conversation to read it."
				createClient={createInspectionChatClient}
			/>
		</div>
	);
}
