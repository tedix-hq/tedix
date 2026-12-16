import type { ReactNode } from "react";
import { Collapsible, CollapsibleContent } from "@/components/kumo/collapsible";
import { ConversationCapabilityPalette } from "@/components/conversation-capability-palette";
import { ContextUsedInspector } from "@/components/chat-context-used";
import { ConversationCostChip } from "@/components/chat-message-parts";
import type { ChatContext } from "@/components/chat-transcript";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";

export function ChatThreadHeader({
	conversationId,
	composerOnly,
	detailsOpen,
	detailsActions,
	runSet,
	workspaceId,
	context,
}: {
	conversationId: string | null;
	composerOnly: boolean;
	detailsOpen: boolean;
	detailsActions: ReactNode;
	runSet: HomeRunSet | undefined;
	workspaceId: string | undefined;
	context: ChatContext | undefined;
}) {
	if (composerOnly || conversationId === null) return null;
	return (
		// Opened by the "Chat details" icon in the conversation header,
		// which names this id in aria-controls.
		<Collapsible className="shrink-0" open={detailsOpen}>
			<CollapsibleContent id="chat-details-panel">
				<div className="flex flex-wrap items-center justify-end gap-2 pt-2">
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
			</CollapsibleContent>
		</Collapsible>
	);
}
