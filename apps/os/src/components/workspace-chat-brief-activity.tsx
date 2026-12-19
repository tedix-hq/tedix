import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { Button } from "./kumo/button";
import { Link } from "./kumo/link";
import { launchedRuns } from "./workspace-chat-linked-work";

function chatTasks(turns: ChatTurn[], conversationId: string | null) {
	const tasks = new Map<
		string,
		{ title: string; status: string; result?: string }
	>();
	for (const turn of turns) {
		if (turn.conversationId !== conversationId) continue;
		for (const [id, run] of launchedRuns(turn))
			tasks.set(id, { title: run.title, status: "Started" });
		if (turn.agentRunAsk)
			tasks.set(turn.agentRunAsk.workItemId, {
				title: turn.agentRunAsk.title,
				status: "Question reported",
			});
		if (turn.runReport)
			tasks.set(turn.runReport.workItemId, {
				title: turn.runReport.title,
				status: "Run ended",
				result: turn.replyDone ? turn.reply : undefined,
			});
	}
	return Array.from(tasks).reverse();
}

export function WorkspaceChatBriefActivity({
	requests,
	running,
	turns,
	conversationId,
	open,
	onSelect,
}: {
	requests: ConversationSummary[];
	running: ConversationSummary[];
	turns: ChatTurn[];
	conversationId: string | null;
	open: boolean;
	onSelect: (id: string) => void;
}) {
	const tasks = open ? chatTasks(turns, conversationId) : [];
	const conversations = [...requests, ...running];
	return (
		<>
			<section className="grid gap-1">
				<h3>Across this workspace</h3>
				{!conversations.length && (
					<p className="text-kumo-subtle">
						No running chats or approvals shown.
					</p>
				)}
				{conversations.map((row) => (
					<Button
						key={row.id}
						size="sm"
						variant="ghost"
						className="min-w-0 justify-between"
						onClick={() => onSelect(row.id)}
					>
						<span className="truncate">{row.title || "Conversation"}</span>
						<span>
							{row.pendingApprovals
								? `Needs review · ${row.pendingApprovals}`
								: "Running"}
						</span>
					</Button>
				))}
			</section>
			{tasks.length > 0 && (
				<section className="grid gap-3">
					<h3>Tasks in this chat · latest loaded updates</h3>
					{tasks.map(([id, task]) => (
						<div key={id} className="grid gap-1">
							<Link href={`/work/items/${encodeURIComponent(id)}`}>
								{task.title}
							</Link>
							<span className="text-kumo-subtle">{task.status}</span>
							{task.result && (
								<p className="line-clamp-3 break-words">{task.result}</p>
							)}
						</div>
					))}
				</section>
			)}
		</>
	);
}
