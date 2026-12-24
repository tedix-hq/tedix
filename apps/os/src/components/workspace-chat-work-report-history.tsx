import { ChatMarkdown } from "@/components/chat-markdown";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { formatDayAwareTimestamp } from "./workspace-chat-step-detail";

export function WorkReportHistory({ reports }: { reports?: ChatTurn[] }) {
	if (!reports?.length) return null;
	return (
		<Collapsible>
			<CollapsibleDefaultTrigger>
				{reports.length === 1
					? "1 repeated update"
					: `${reports.length} repeated updates`}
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
								<ChatMarkdown content={report.reply} />
							</div>
						</div>
					))}
				</div>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
