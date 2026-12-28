import { LoadError } from "@/components/kumo/alert";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { formatDateTime } from "@/lib/time";
import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import type { AgentLessonEntry } from "@tedix/api-contract/schemas/agent-session-lessons";

function feedbackToday(
	lessons: AgentLessonEntry[],
	now: Date,
	timeZone?: string,
) {
	const day = (date: Date) =>
		formatDateTime(
			date,
			{
				timeZone,
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
			},
			"en-CA",
		);
	return lessons.filter(
		(lesson) =>
			lesson.fromCallerFeedback &&
			lesson.addedAt &&
			day(new Date(lesson.addedAt)) === day(now) &&
			lesson.evidence?.sources.some((source) => source.kind === "correction"),
	);
}

export function LearnedToday({ timeZone }: { timeZone?: string }) {
	const query = useQuery({
		...osQuery.agentTurnTriage.listLessons.queryOptions({
			input: { limit: 100 },
		}),
		meta: LIVE_QUERY_META,
	});
	if (query.isError)
		return (
			<LoadError
				title="Learned today is unavailable"
				error={query.error}
				onRetry={() => query.refetch()}
				retrying={query.isFetching}
			/>
		);
	if (!query.data)
		return (
			<p role="status" className="m-0 text-kumo-subtle">
				Loading today’s lessons…
			</p>
		);
	const lessons = feedbackToday(query.data.lessons, new Date(), timeZone);
	return (
		<div className="grid gap-1" aria-label="Learned today">
			<Text weight="semibold">Learned today</Text>
			<Text>
				{lessons.length
					? `${lessons.length} new ${lessons.length === 1 ? "rule" : "rules"} from your feedback today:`
					: "No new rules from your feedback today."}
			</Text>
			{lessons.slice(0, 6).map((lesson) => (
				<Link key={lesson.id} href={`/brain#lesson-${lesson.id}`}>
					{lesson.text}
				</Link>
			))}
			{lessons.length > 6 && (
				<Text tone="secondary">{lessons.length - 6} more in your lessons.</Text>
			)}
		</div>
	);
}
