import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import {
	PageSection,
	SectionDescription,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { ListSkeleton } from "@/components/list-skeleton";
import { Text } from "@/components/kumo/text";
import {
	formatCount,
	formatPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { formatDurationMs } from "@/lib/time";

const METRIC_LABELS = {
	success_rate: "Success rate",
	steps: "Steps",
	duration: "Duration",
	token_cost: "Token cost",
} as const;

const DIRECTION_LABELS = {
	improved: "Improving",
	regressed: "Regressing",
	flat: "Flat",
	insufficient_data: "Not enough data",
} as const;

function seconds(ms: number | null): string {
	return formatDurationMs(ms) ?? "—";
}

function tokens(value: number | null): string {
	return value === null ? "—" : formatCount(Math.round(value));
}

export function TediLearning({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();
	const query = useQuery(
		osQuery.flywheelHealth.learningCurves.queryOptions({
			input: { tediId },
			staleTime: 60_000,
		}),
	);
	const report = query.data;

	return (
		<PageSection aria-labelledby="tedi-learning-title">
			<SectionHeading>
				<SectionTitle id="tedi-learning-title">Learning</SectionTitle>
				<SectionDescription>
					How this tedi does on each kind of task over its completed runs, last{" "}
					{report?.windowDays ?? 30} days.
				</SectionDescription>
			</SectionHeading>
			{query.isPending && <ListSkeleton rows={3} />}
			{query.isError && (
				<LoadError
					title="Learning curves could not be loaded"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			)}
			{report && (
				<>
					<h3 className="type-tedix-body font-semibold">Regressions</h3>
					{report.alerts.length === 0 ? (
						<Text role="body" tone="secondary">
							No regressions found.
						</Text>
					) : (
						<ul className="divide-y divide-kumo-line">
							{report.alerts.map((alert) => (
								<li
									key={`${alert.cohort}-${alert.taskType}-${alert.metric}`}
									className="grid gap-1 py-2 [overflow-wrap:anywhere]"
								>
									<Text role="label" weight="semibold">
										{alert.taskType} · {METRIC_LABELS[alert.metric]} ·{" "}
										{alert.severity === "critical" ? "Critical" : "Warning"}
									</Text>
									<Text role="caption" tone="secondary">
										{alert.message}
									</Text>
								</li>
							))}
						</ul>
					)}
					<h3 className="type-tedix-body font-semibold">Task types</h3>
					{report.curves.length === 0 ? (
						<Text role="body" tone="secondary">
							No completed runs with enough history yet.
						</Text>
					) : (
						<ul className="divide-y divide-kumo-line">
							{report.curves.map((curve) => (
								<li
									key={`${curve.cohort}-${curve.taskType}`}
									className="grid min-w-0 gap-2 py-2 [overflow-wrap:anywhere]"
								>
									<Text role="label" weight="semibold">
										{curve.taskType} · {DIRECTION_LABELS[curve.direction]} ·{" "}
										{formatCount(curve.totalEpisodes)} runs
									</Text>
									<Table scrollLabel={`${curve.taskType} learning history`}>
										<TableHeader>
											<TableRow>
												<TableHead>Period</TableHead>
												<TableHead>Success</TableHead>
												<TableHead>Steps</TableHead>
												<TableHead>Duration</TableHead>
												<TableHead>Tokens</TableHead>
											</TableRow>
										</TableHeader>
										<TableBody>
											{curve.points.map((point) => (
												<TableRow key={point.fromEpisode}>
													<TableCell>
														From run {formatCount(point.fromEpisode)} (
														{formatCount(point.episodeCount)})
													</TableCell>
													<TableCell>
														{formatPercent(point.successRate, 0)}
													</TableCell>
													<TableCell>
														{formatCount(Math.round(point.averageSteps))}
													</TableCell>
													<TableCell>
														{seconds(point.averageDurationMs)}
													</TableCell>
													<TableCell>
														{tokens(point.averageTokenCost)}
													</TableCell>
												</TableRow>
											))}
										</TableBody>
									</Table>
								</li>
							))}
						</ul>
					)}
				</>
			)}
		</PageSection>
	);
}
