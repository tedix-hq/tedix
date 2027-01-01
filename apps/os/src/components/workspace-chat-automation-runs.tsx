import type { OsChatSchedule } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { useOsFormattingPreferences } from "@/lib/format";
import { formatScheduleTimestamp } from "@/lib/time";

const results = {
	running: "Running",
	completed: "Completed",
	failed: "Failed",
	canceled: "Canceled",
	awaiting_approval: "Waiting for approval",
};

export function WorkspaceChatAutomationRuns({
	item,
	workspaceId,
	conversationId,
	busy,
	onRetry,
}: {
	item: OsChatSchedule;
	workspaceId: string;
	conversationId: string;
	busy: boolean;
	onRetry: (turnId: string) => void;
}) {
	useOsFormattingPreferences();
	if (!item.pastRuns) return null;

	return (
		<Collapsible>
			<CollapsibleDefaultTrigger>Past runs</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				{item.pastRuns.length === 0 ? (
					<Text role="caption" tone="secondary">
						This task hasn’t run yet.
					</Text>
				) : (
					<ol className="m-0 grid list-none gap-2 p-0">
						{item.pastRuns.map((run) => (
							<li key={run.turnId} className="grid min-w-0 gap-0.5">
								<Text role="caption" tone="secondary">
									<time dateTime={run.startedAt}>
										{formatScheduleTimestamp(run.startedAt)}
									</time>
									{" · "}
									{run.trial ? "Trial · " : null}
									{results[run.status]}
								</Text>
								{run.reason ? (
									<Text role="caption" tone="error" className="wrap-anywhere">
										{run.reason}
									</Text>
								) : null}
								<div className="flex flex-wrap items-center gap-x-2">
									<Link
										className="type-tedix-caption"
										href={`/chat?${new URLSearchParams({
											workspace: workspaceId,
											conversation: tediChatConversationId(
												workspaceId,
												conversationId,
											),
											message: run.turnId,
										})}`}
									>
										{run.status === "failed"
											? "Open failed run"
											: "Open answer"}
									</Link>
									{run.status === "failed" && !run.trial ? (
										<Button
											variant="ghost"
											size="sm"
											disabled={busy}
											onClick={() => onRetry(run.turnId)}
										>
											{item.paused ? "Resume and run again" : "Run again"}
										</Button>
									) : null}
								</div>
							</li>
						))}
					</ol>
				)}
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
