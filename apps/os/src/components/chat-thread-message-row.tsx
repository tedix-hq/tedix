import type { CarriedAnswer } from "@/lib/carried-answer";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import { ChatReplyDisclosure } from "./chat-reply-disclosure";
import { ContinueInNewChatButton } from "./continue-in-new-chat-button";
import { StartSideChatButton } from "./start-side-chat-button";
import { DelegationSummaryRow } from "@/components/chat-delegation-cards";
import { ChatAgentRunRow } from "@/components/chat-agent-run-row";
import { MachineActivity } from "@/components/machine-activity";
import type { useChatAgentRuns } from "@/lib/use-chat-agent-runs";
import type { useTediNames } from "@/lib/use-tedi-names";
import { ChatMessageBubble } from "@/components/chat-message-bubble";
import { ChatMessageWidgets } from "@/components/chat-message-widgets";
import type {
	ChatContext,
	finishedDelegationsByMessage,
} from "@/components/chat-transcript";
import { decodeChatContext } from "@/components/chat-transcript";

/** One durable message with its fold and side-chat controls, widgets,
 * finished delegation summary, machine activity and agent runs. */
export function ChatThreadMessageRow({
	message,
	searchMatch,
	runActive,
	readingMode,
	folded: foldedReply,
	onFold,
	onStartSideChat,
	onCarryAnswer,
	latest,
	onRegenerate,
	regenerateDisabled,
	showExecutionLink,
	context,
	workspaceId,
	onFollowUp,
	finishedDelegations,
	tediNames,
	agentRuns,
	onRunInCloud,
}: {
	message: HomeMessage;
	searchMatch?: boolean;
	runActive: boolean;
	readingMode: boolean;
	folded: boolean;
	onFold: (folded: boolean) => void;
	onStartSideChat?: (text: string) => void;
	onCarryAnswer?: (answer: CarriedAnswer) => void;
	latest: boolean;
	onRegenerate?: () => void;
	regenerateDisabled: boolean;
	showExecutionLink: boolean;
	context: ChatContext | undefined;
	workspaceId: string | undefined;
	onFollowUp: (content: string) => void;
	finishedDelegations: ReturnType<typeof finishedDelegationsByMessage>;
	tediNames: ReturnType<typeof useTediNames>;
	agentRuns: ReturnType<typeof useChatAgentRuns>;
	onRunInCloud?: (task: string, machine: string) => void;
}) {
	const text = decodeChatContext(message.content).content;
	const canFold =
		readingMode && message.role === "assistant" && !runActive && Boolean(text);
	// A person's own message offers it in its time row.
	const canStartSideChat =
		onStartSideChat && text && message.role === "assistant";
	const canCarryAnswer =
		onCarryAnswer && message.role === "assistant" && !runActive && text;
	const folded = canFold && foldedReply;
	const work = finishedDelegations.get(message.id);
	return (
		<>
			{canFold || canStartSideChat || canCarryAnswer ? (
				<li
					className={`flex flex-wrap gap-1 text-kumo-subtle ${folded ? "" : "-mt-4 -mb-3 opacity-0"} transition-opacity duration-tedix-fast focus-within:opacity-100 hover:opacity-100 motion-reduce:transition-none coarse:opacity-100 [&:has(+*:hover)]:opacity-100`}
				>
					{canFold ? (
						<ChatReplyDisclosure
							folded={folded}
							onToggle={() => onFold(!folded)}
						/>
					) : null}
					{canStartSideChat ? (
						<StartSideChatButton onClick={() => onStartSideChat(text)} />
					) : null}
					{canCarryAnswer ? (
						<ContinueInNewChatButton
							onClick={() => onCarryAnswer({ id: message.id, text })}
						/>
					) : null}
				</li>
			) : null}
			{folded ? null : (
				<ChatMessageBubble
					message={message}
					searchMatch={searchMatch}
					latest={latest}
					showExecutionLink={showExecutionLink}
					context={context}
					workspaceId={workspaceId}
					onRegenerate={onRegenerate}
					regenerateDisabled={regenerateDisabled}
					runActive={runActive}
					onStartSideChat={onStartSideChat}
				/>
			)}
			<ChatMessageWidgets message={message} onFollowUp={onFollowUp} />
			{work ? (
				<DelegationSummaryRow
					work={work}
					tediName={
						work.delegatedTediId ? tediNames[work.delegatedTediId] : null
					}
				/>
			) : null}
			<MachineActivity
				actions={agentRuns.machineActions.forMessage(message.id)}
				onRunInCloud={onRunInCloud}
			/>
			{agentRuns.forMessage(message.id).map((agentRun) => (
				<ChatAgentRunRow key={agentRun.workItemId} agentRun={agentRun} />
			))}
		</>
	);
}
