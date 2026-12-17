import { LoadError } from "@/components/kumo/alert";
import { decisionCaptureSummary } from "@/lib/work-interaction-display";
import { useQuery } from "@tanstack/react-query";
import { MetricGrid } from "@/components/kumo/metric-grid";
import { MetricTile } from "@/components/metric-tile";
import { OfficeReadError } from "@/components/office-read-error";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import {
	captureHealthQueryOptions,
	replyDraftAcceptanceQueryOptions,
	workOfficeKnocksQueryOptions,
	workUrgentInteractionsQueryOptions,
} from "@/lib/query-options/work-operations";
import { useOsFormattingPreferences, formatCount } from "@/lib/format";
import { officeHasMoreKnocks, isToday } from "@/components/office-knocks";

function formatRequestCount(count: number, more: boolean): string {
	return `${count}${more ? "+" : ""}`;
}

export function OfficeSummarySentence({
	knocks,
	more,
	answered,
	waiting,
}: {
	knocks: number;
	more: boolean;
	answered: number;
	waiting: number;
}) {
	if (knocks === 0 && !more) return <>Quiet so far: no requests today.</>;
	const count = formatRequestCount(knocks, more);
	if (waiting === 0)
		return (
			<>
				Nothing needs you. {answered} of today's {count} requests were answered
				for you.
			</>
		);
	return (
		<>
			{waiting} {waiting === 1 ? "thing needs" : "things need"} you. {answered}{" "}
			of today's {count} requests were answered for you.
		</>
	);
}

export function useTodayKnocks(since: string) {
	const knocks = useQuery({
		...workOfficeKnocksQueryOptions(),
		select: (page) => ({
			...page,
			data: page.data.filter(
				(row) =>
					decisionCaptureSummary(row.request.metadata) &&
					isToday(row.request.requestedAt, since),
			),
		}),
	});
	const rows = knocks.data?.data ?? [];
	return {
		knocks,
		rows,
		more: officeHasMoreKnocks(knocks.data),
	};
}

export function useTodayTotals(since: string) {
	const acceptance = useQuery(replyDraftAcceptanceQueryOptions(since));
	const urgent = useQuery(workUrgentInteractionsQueryOptions());
	const totals = (acceptance.data?.byTurnType ?? []).reduce(
		(sum, row) => ({
			answered: sum.answered + row.autoSent,
			corrected: sum.corrected + row.edited + row.replaced + row.overridden,
		}),
		{ answered: 0, corrected: 0 },
	);
	return {
		...totals,
		waiting: urgent.data?.data.length ?? 0,
		acceptance,
		urgent,
	};
}

export function OfficeSummary({ since }: { since: string }) {
	const { knocks, rows, more } = useTodayKnocks(since);
	const totals = useTodayTotals(since);
	if (knocks.isError || totals.acceptance.isError || totals.urgent.isError)
		return "Review requests and replies from your agents.";
	if (
		knocks.isPending ||
		totals.acceptance.isPending ||
		totals.urgent.isPending
	)
		return (
			<span
				className="skeleton-line block h-4 w-64 max-w-full rounded-lg bg-kumo-fill"
				role="status"
				aria-label="Loading today's requests"
				aria-busy="true"
			/>
		);
	return (
		<OfficeSummarySentence
			knocks={rows.length}
			more={more}
			answered={totals.answered}
			waiting={totals.waiting}
		/>
	);
}

/** The silent-failure line: zero turns on a working day means capture broke. */
function captureHealthLine(counts: {
	turns: number;
	drafts: number;
	lessons: number;
}): string {
	return `Health: ${counts.turns} turns · ${counts.drafts} drafts · ${counts.lessons} lessons today`;
}

export function TodayTiles({ since }: { since: string }) {
	const { knocks, rows, more } = useTodayKnocks(since);
	const totals = useTodayTotals(since);
	const health = useQuery(captureHealthQueryOptions(since));
	const failures = [
		{ resource: "requests", query: knocks },
		{ resource: "reply outcomes", query: totals.acceptance },
		{ resource: "requests waiting for you", query: totals.urgent },
	].filter(({ query }) => query.isError);
	if (failures.length)
		return (
			<>
				{failures.map(({ resource, query }) => (
					<LoadError
						key={resource}
						title={`Couldn't load ${resource}`}
						error={query.error}
						onRetry={query.refetch}
						retrying={query.isFetching}
					/>
				))}
			</>
		);
	if (
		knocks.isPending ||
		totals.acceptance.isPending ||
		totals.urgent.isPending
	)
		return (
			<div
				className="grid grid-cols-2 gap-2 sm:grid-cols-4"
				role="status"
				aria-busy="true"
				aria-label="Loading today"
			>
				{["requests", "answered", "waiting", "corrected"].map((metric) => (
					<Skeleton key={metric} className="h-24" />
				))}
			</div>
		);
	return (
		<div className="grid gap-2">
			<TodayMetrics
				knocks={formatRequestCount(rows.length, more)}
				totals={totals}
			/>
			{health.isError ? (
				<OfficeReadError
					resource="capture health"
					error={health.error}
					onRetry={health.refetch}
					retrying={health.isFetching}
				/>
			) : health.data ? (
				<div className="grid gap-1">
					<Text as="p" role="label" tone="secondary">
						{captureHealthLine(health.data)}
					</Text>
					{health.data.turns === 0 ? (
						<Text as="p" role="label" tone="secondary">
							No agent turns captured today. Unattended sessions and context
							checks do not create requests.
						</Text>
					) : null}
				</div>
			) : null}
		</div>
	);
}

function TodayMetrics({
	knocks,
	totals,
}: {
	knocks: string;
	totals: ReturnType<typeof useTodayTotals>;
}) {
	useOsFormattingPreferences();
	return (
		<MetricGrid columns={4} appearance="bounded" aria-label="Today">
			<MetricTile
				className="py-4"
				emphasis="metric"
				tile={{
					state: "measured",
					label: "Requests today",
					value: knocks,
					window: "today",
					source: "requests",
				}}
			/>
			<MetricTile
				className="py-4"
				emphasis="metric"
				tile={{
					state: "measured",
					label: "Answered for you",
					value: formatCount(totals.answered),
					window: "today",
					source: "reply outcomes",
				}}
			/>
			<MetricTile
				className="py-4"
				emphasis="metric"
				tile={{
					state: "measured",
					label: "Needs you",
					value: formatCount(totals.waiting),
					window: "now",
					source: "open requests",
					href: "/work?tab=needs-you&type=questions",
				}}
			/>
			<MetricTile
				className="py-4"
				emphasis="metric"
				tile={{
					state: "measured",
					label: "You corrected",
					value: formatCount(totals.corrected),
					window: "today",
					source: "reply outcomes",
				}}
			/>
		</MetricGrid>
	);
}
