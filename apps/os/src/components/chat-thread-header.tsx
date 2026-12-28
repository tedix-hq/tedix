import { ChatBrowserActivity } from "./chat-browser-activity";
import type { ReactNode } from "react";
import { ChatDetails, ChatDetailsSection } from "./chat-details";
import { useChatReadingMode } from "./chat-reading-context";
import { ChatExecutionDetailsButton } from "./chat-execution-sheet";
import { ChatOutputLinks } from "./chat-output-links";
import { AgentRunCard } from "./agent-run-card";
import { Text } from "./kumo/text";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import type { useChatApprovals } from "./use-chat-approvals";
import type { useChatAgentRuns } from "@/lib/use-chat-agent-runs";
import { assistantLinkedOutputIds } from "@/lib/output-navigation";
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
	approvals,
}: {
	conversationId: string | null;
	composerOnly: boolean;
	detailsActions: ReactNode;
	runSet: HomeRunSet | undefined;
	workspaceId: string | undefined;
	context: ChatContext | undefined;
	messages: readonly HomeMessage[];
	agentRuns: ReturnType<typeof useChatAgentRuns>;
	approvals: ReturnType<typeof useChatApprovals>["approvalCards"];
}) {
	const readingMode = useChatReadingMode();
	if (!readingMode || composerOnly || conversationId === null) return null;
	const work = new Map(
		[
			...messages.flatMap((message) => agentRuns.forMessage(message.id)),
			...agentRuns.fromStream,
		].map((run) => [run.workItemId, run]),
	);
	const runs = runSet?.runs ?? [];
	const linkedOutputs = assistantLinkedOutputIds(messages);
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
			<ChatDetailsSection
				title="Work"
				empty="No linked Work in loaded messages."
			>
				{work.size ? (
					<ul className="m-0 grid list-none gap-2 p-0">
						{[...work.values()].map((run) => (
							<AgentRunCard key={run.workItemId} agentRun={run} />
						))}
					</ul>
				) : null}
			</ChatDetailsSection>
			<ChatDetailsSection
				title="Outputs"
				empty="No linked outputs in loaded messages."
			>
				{linkedOutputs.length ? <ChatOutputLinks ids={linkedOutputs} /> : null}
			</ChatDetailsSection>
			<ChatDetailsSection title="Decisions" empty="No decisions waiting here.">
				{approvals.length
					? approvals.map((approval) => (
							<div
								key={approval.approvalId}
								className="grid min-w-0 gap-0.5 py-1"
							>
								<Text role="control" className="wrap-anywhere">
									{approval.summary}
								</Text>
								<Text role="caption" tone="secondary">
									{approval.expired
										? "Expired"
										: approval.status === "escalated"
											? "Escalated"
											: "Waiting for approval"}
								</Text>
							</div>
						))
					: null}
			</ChatDetailsSection>
			<ChatDetailsSection title="Activity" empty="No recorded runs.">
				{runs.length
					? runs.slice(0, 12).map((run) => (
							<div
								key={run.id}
								className="flex items-center justify-between gap-2"
							>
								<Text as="span" role="caption">
									{run.status.replaceAll("_", " ")}
								</Text>
								<ChatExecutionDetailsButton runId={run.id} />
							</div>
						))
					: null}
			</ChatDetailsSection>
		</ChatDetails>
	);
}
