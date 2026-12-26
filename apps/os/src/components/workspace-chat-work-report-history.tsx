import { ChatMarkdown } from "@/components/chat-markdown";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { formatDayAwareTimestamp } from "./workspace-chat-step-detail";

const RUN_CHANGE_LABELS = {
	lane_stale: "runner stopped responding",
	attempt_expired: "run expired",
	attempt_started: "run restarted",
};

export function WorkReportHistory({ reports }: { reports?: ChatTurn[] }) {
	const latest = reports?.at(-1);
	const change = latest?.workRunChanges?.at(-1);
	if (!reports || !latest || !change) return null;
	return (
		<Collapsible>
			<CollapsibleDefaultTrigger>
				{reports.length === 1
					? "1 repeated update"
					: `${reports.length} repeated updates`}
				{` · Latest: ${RUN_CHANGE_LABELS[change]}, ${formatDayAwareTimestamp(Date.parse(latest.startedAt))}`}
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<div className="grid gap-2">
					{reports.map((report) => (
						<div key={report.turnId}>
							<Text as="span" role="caption" tone="secondary">
								<time dateTime={report.startedAt}>
									{formatDayAwareTimestamp(Date.parse(report.startedAt))}
								</time>
							</Text>
							<div className="workspace-chat-prose">
								<ChatMarkdown content={report.reply} preserveLineBreaks />
							</div>
						</div>
					))}
				</div>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
