import type { RecurringLearningIssue } from "@tedix/api-contract/schemas/learning-feedback";
import { Badge } from "@/components/kumo/badge";
import { Text } from "@/components/kumo/text";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { absoluteDate } from "@/lib/time";

function eventKindSummary(eventKinds: Record<string, number>): string {
	return Object.entries(eventKinds)
		.filter(([, count]) => count > 0)
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.map(
			([kind, count]) => `${formatCount(count)} ${kind.replaceAll("_", " ")}`,
		)
		.join(", ");
}

export function RecurringIssueRow({
	issue,
	proposalCount,
}: {
	issue: RecurringLearningIssue;
	proposalCount: number;
}) {
	useOsFormattingPreferences();
	return (
		<li
			data-issue={issue.issueKey}
			className="grid min-w-0 gap-1 rounded-lg px-3 py-2"
		>
			<span className="flex min-w-0 flex-wrap items-center gap-1.5">
				<Badge variant={issue.eligible ? "warning" : "outline"}>
					{issue.eligible ? "Recurring" : "Watching"}
				</Badge>
				<Text
					as="strong"
					role="body"
					tone="strong"
					weight="medium"
					className="min-w-0 truncate"
				>
					{issue.issueKey}
				</Text>
			</span>
			<Text as="span" role="label" tone="secondary" className="tabular-nums">
				{formatCount(issue.negativeCount)} of{" "}
				{formatCount(issue.occurrenceCount)} interactions went badly (
				{eventKindSummary(issue.eventKinds)}) ·{" "}
				{formatCount(issue.uniqueActorCount)}{" "}
				{issue.uniqueActorCount === 1 ? "person" : "people"} ·{" "}
				{absoluteDate(issue.firstOccurredAt)} to{" "}
				{absoluteDate(issue.lastOccurredAt)} ·{" "}
				{proposalCount === 0
					? "no proposal yet"
					: `${formatCount(proposalCount)} ${proposalCount === 1 ? "proposal" : "proposals"}`}
			</Text>
		</li>
	);
}
