import { ChatBrowserActivity } from "./chat-browser-activity";
import { workspaceBrowserActivity } from "@/lib/browser-activity";
import { AgentRunCard } from "@/components/agent-run-card";
import { ChatDetailsSection } from "@/components/chat-details";
import { ChatSideChatsSection } from "@/components/chat-side-chats-section";
import { WorkspaceChatAutomations } from "@/components/workspace-chat-automations";
import { ChatOutputLinks } from "@/components/chat-output-links";
import { Text } from "@/components/kumo/text";
import { assistantLinkedOutputIds } from "@/lib/output-navigation";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { Activity } from "./workspace-chat-activity";
import { approvalStatus } from "./workspace-chat-approval";
import {
	latestLinkedWork,
	launchedRuns,
	LinkedWorkCard,
} from "./workspace-chat-linked-work";

export function WorkspaceChatDetails({
	workspaceId,
	conversationId,
	viewOnly,
	turns,
}: {
	workspaceId: string;
	conversationId: string;
	viewOnly: boolean;
	turns: readonly ChatTurn[];
}) {
	const work = latestLinkedWork(turns);
	const runs = new Map(turns.flatMap((turn) => [...launchedRuns(turn)]));
	for (const card of work) runs.delete(card.workItemId);
	const decisions = turns.flatMap((turn) => turn.approvals);
	const outputLabels = new Map<string, string>();
	const outputs = new Set(
		assistantLinkedOutputIds(
			turns.map((turn) => ({
				role: "assistant",
				content: turn.reply,
			})),
		),
	);
	for (const turn of turns) {
		for (const file of turn.attachments ?? []) {
			if (file.chatOnly) continue;
			outputs.add(file.outputId);
			outputLabels.set(file.outputId, file.title);
		}
		for (const approval of turn.approvals) {
			const id = approval.execution?.output?.outputId;
			if (id) outputs.add(id);
		}
	}
	const activity = turns
		.filter((turn) => turn.steps.length)
		.slice(-12)
		.reverse();
	return (
		<>
			{viewOnly ? null : (
				<WorkspaceChatAutomations
					key={conversationId}
					workspaceId={workspaceId}
					conversationId={conversationId}
					turns={turns}
				/>
			)}
			<ChatSideChatsSection />
			<ChatBrowserActivity entries={workspaceBrowserActivity(turns)} />
			<ChatDetailsSection title="Work" empty="No linked Work in loaded turns.">
				{work.length || runs.size ? (
					<>
						{work.map((card) => (
							<LinkedWorkCard key={card.workItemId} card={card} />
						))}
						{runs.size ? (
							<ul className="m-0 grid list-none gap-2 p-0">
								{[...runs.values()].map((run) => (
									<AgentRunCard key={run.workItemId} agentRun={run} />
								))}
							</ul>
						) : null}
					</>
				) : null}
			</ChatDetailsSection>
			<ChatDetailsSection
				title="Outputs"
				empty="No linked outputs in loaded turns."
			>
				{outputs.size ? (
					<ChatOutputLinks ids={[...outputs]} labels={outputLabels} />
				) : null}
			</ChatDetailsSection>
			<ChatDetailsSection
				title="Decisions"
				empty="No approval requests in loaded turns."
			>
				{decisions.length
					? decisions.map((approval) => (
							<div
								key={approval.approvalId}
								className="grid min-w-0 gap-0.5 py-1"
							>
								<Text role="control" className="wrap-anywhere">
									{approval.title}
								</Text>
								<Text role="caption" tone="secondary">
									{approval.expired
										? "Expired"
										: approval.dependsOnRejected
											? "Dependency denied"
											: approvalStatus(approval)}
								</Text>
							</div>
						))
					: null}
			</ChatDetailsSection>
			<ChatDetailsSection
				title="Activity"
				empty="No recorded steps in loaded turns."
			>
				{activity.length
					? activity.map((turn) => (
							<div key={turn.turnId} className="min-w-0">
								{turn.text ? (
									<Text role="caption" tone="secondary" truncate>
										{turn.text}
									</Text>
								) : null}
								<Activity
									steps={turn.steps}
									approvals={turn.approvals}
									ranOn={null}
								/>
							</div>
						))
					: null}
			</ChatDetailsSection>
		</>
	);
}
