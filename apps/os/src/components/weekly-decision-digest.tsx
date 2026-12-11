import { formatPercent } from "@/lib/format";
import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import { classReadiness } from "@/lib/decision-deck";
import { attentionMetrics } from "@/lib/deck-attention";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { LoadError } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import { OS_COPY } from "@/shared/os-copy";

export function WeeklyDecisionDigest() {
	const query = useQuery(
		osQuery.learningFeedback.listInteractions.queryOptions({
			input: { scopeKind: "personal", limit: 200 },
		}),
	);
	const now = Date.now();
	const since = now - 7 * 86_400_000;
	const weeklyEvents = (query.data?.events ?? []).filter((event) => {
		const at = Date.parse(event.occurredAt);
		return at >= since && at <= now;
	});
	const events = weeklyEvents
		.filter(
			(event) =>
				event.surface === "decision_capture" &&
				event.metadata?.answerSource === "os-decision-card",
		)
		.sort(
			(a, b) =>
				Date.parse(b.occurredAt) - Date.parse(a.occurredAt) ||
				a.id.localeCompare(b.id),
		);
	const classes = [
		...new Set(
			events.flatMap((event) =>
				typeof event.metadata?.decisionClass === "string"
					? [event.metadata.decisionClass]
					: [],
			),
		),
	];
	const metrics = attentionMetrics(weeklyEvents);
	if (query.isError)
		return (
			<LoadError
				title="The weekly digest could not be loaded"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	if (!classes.length && !metrics.measuredDecisions) return null;
	return (
		<Surface
			tier="panel"
			render={<section aria-label={OS_COPY.decisionDeck.weeklyTitle} />}
			className="grid gap-3 p-4"
		>
			<Text weight="semibold">{OS_COPY.decisionDeck.weeklyTitle}</Text>
			<Text tone="secondary">{OS_COPY.decisionDeck.weeklyScope}</Text>
			{metrics.medianMs !== null && (
				<Text>
					Median decision time {Math.round(metrics.medianMs / 1000)} s;{" "}
					{metrics.withoutDetailsRate === null
						? "details use not measured yet"
						: `${formatPercent(metrics.withoutDetailsRate)} decided without opening details`}
					.
				</Text>
			)}
			{classes.map((classId) => {
				const rows = events.filter(
					(event) => event.metadata?.decisionClass === classId,
				);
				const readiness = classReadiness(
					rows.map((event) => ({
						id: event.id,
						requestId: event.targetId ?? undefined,
						classId,
						choice: String(event.metadata?.decisionChoice),
						signal: String(event.metadata?.feedbackSignal),
						at: event.occurredAt,
					})),
					classId,
					5,
				);
				return (
					<div key={classId} className="flex flex-wrap justify-between gap-2">
						<Text>
							{classId.replaceAll(/[-_]/g, " ")}:{" "}
							{OS_COPY.decisionDeck.learnedApprovals(readiness.unchanged)}
						</Text>
						{rows[0]?.targetId && (
							<Link href={`/work/interactions/${rows[0].targetId}`}>
								{OS_COPY.decisionDeck.readReceipt}
							</Link>
						)}
					</div>
				);
			})}
		</Surface>
	);
}
