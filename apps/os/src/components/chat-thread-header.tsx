import { ChatBrowserActivity } from "./chat-browser-activity";
import type { ReactNode } from "react";
import { ChatDetails } from "./chat-details";
import { useChatReadingMode } from "./chat-reading-context";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import type { useChatAgentRuns } from "@/lib/use-chat-agent-runs";
import { assistantLinkedOutputIds } from "@/lib/output-navigation";
import { usePublishChatPanelItems } from "./chat-panel-context";
import { ConversationCapabilityPalette } from "@/components/conversation-capability-palette";
import { ContextUsedInspector } from "@/components/chat-context-used";
import { ConversationCostChip } from "@/components/chat-message-parts";
import type { ChatContext } from "@/components/chat-transcript";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";

export function ChatThreadHeader({
	conversationId,
	composerOnly,
	detailsActions,
	runSet,
	workspaceId,
	context,
	messages,
	agentRuns,
}: {
	conversationId: string | null;
	composerOnly: boolean;
	detailsActions: ReactNode;
	runSet: HomeRunSet | undefined;
	workspaceId: string | undefined;
	context: ChatContext | undefined;
	messages: readonly HomeMessage[];
	agentRuns: ReturnType<typeof useChatAgentRuns>;
}) {
	const readingMode = useChatReadingMode();
	usePublishChatPanelItems(
		() => ({
			runs: agentRuns.all.map((run) => ({ ...run, delegated: true })),
			files: assistantLinkedOutputIds(messages).map((id) => ({
				id,
				title: "File",
			})),
		}),
		readingMode && !composerOnly && conversationId !== null,
	);
	if (!readingMode || composerOnly || conversationId === null) return null;
	return (
		<ChatDetails>
			<div className="flex flex-wrap items-center gap-2">
				{detailsActions}
				<ConversationCapabilityPalette conversationId={conversationId} />
				{runSet !== undefined ? (
					<>
						<ContextUsedInspector
							runs={runSet.runs}
							workspaceId={workspaceId}
							context={context}
						/>
						<ConversationCostChip runs={runSet.runs} />
					</>
				) : null}
			</div>
			<ChatBrowserActivity entries={agentRuns.browserActivity} />
		</ChatDetails>
	);
}
