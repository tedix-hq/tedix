import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { ListState } from "@/components/list-state";
import { SkillRunChart } from "@/components/skill-run-chart";
import { formatCount, formatPercent } from "@/lib/format";
import {
	skillRetrievalOutcomesQueryOptions,
	skillRunsQueryOptions,
} from "@/lib/query-options/skills";
import {
	METRIC_RANGES,
	METRIC_RUN_LIMIT,
	type MetricRange,
	metricRangeStart,
	skillRunMetrics,
} from "@/lib/skill-run-metrics";
import { formatDurationMs } from "@/lib/time";

export function SkillMetricsSection({ skillId }: { skillId: string }) {
	const [range, setRange] = useState<MetricRange>("7d");
	// The start is cut to the hour, so the read keeps one key while it stands.
	const runs = useQuery(
		skillRunsQueryOptions(
			skillId,
			{ startedAfter: metricRangeStart(range) },
			METRIC_RUN_LIMIT,
		),
	);
	const metrics = runs.data ? skillRunMetrics(runs.data.runs, range) : null;
	const capped = (runs.data?.runs.length ?? 0) >= METRIC_RUN_LIMIT;
	const none = metrics?.runs === 0;
	return (
		<PageSection aria-labelledby="skill-metrics-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="skill-metrics-title">How it is doing</SectionTitle>
					{capped ? (
						<SectionDescription>
							Counts cover the latest {METRIC_RUN_LIMIT} runs in this time.
						</SectionDescription>
					) : null}
				</SectionHeading>
				<SegmentedControl
					ariaLabel="Time range"
					compact
					value={range}
					onValueChange={setRange}
					options={METRIC_RANGES.map((value) => ({
						value,
						label: value,
					}))}
				/>
			</SectionHeader>
			<ListState
				query={runs}
				label="run counts"
				rows={1}
				rowClassName="h-24"
				isEmpty={false}
				empty={null}
			/>
			{metrics ? (
				<>
					<MetricGrid appearance="bounded" aria-label="Run counts" columns={4}>
						<MetricItem label="Runs" value={formatCount(metrics.runs)} />
						<MetricItem
							label="Success rate"
							value={
								metrics.successRate == null
									? "—"
									: formatPercent(metrics.successRate)
							}
							description={
								none
									? "No runs in this time."
									: metrics.successRate == null
										? "Nothing has finished yet."
										: `${formatCount(metrics.completed)} of ${formatCount(metrics.completed + metrics.failed)} finished runs completed.`
							}
						/>
						<MetricItem
							label="Typical time"
							value={formatDurationMs(metrics.medianDurationMs) ?? "—"}
							description="Median of completed runs."
						/>
						<MetricItem
							label="Failures"
							value={formatCount(metrics.failed)}
							valueTone={metrics.failed > 0 ? "error" : "strong"}
						/>
					</MetricGrid>
					<SkillRunChart buckets={metrics.buckets} range={range} />
				</>
			) : null}
		</PageSection>
	);
}

export function SkillRetrievalOutcomes({ skillId }: { skillId: string }) {
	const outcomes = useQuery(skillRetrievalOutcomesQueryOptions(skillId));
	const counts = outcomes.data;
	// Nothing to say about a skill no agent has picked, such as a new one.
	if (
		outcomes.isPending ||
		(counts && counts.succeeded + counts.failed + counts.unknown === 0)
	)
		return null;
	return (
		<PageSection aria-labelledby="skill-retrieval-outcomes-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="skill-retrieval-outcomes-title">
						When an agent picked it
					</SectionTitle>
					<SectionDescription>
						How its runs ended in the past 24 hours. “Could not verify” means no
						matching run was found.
						{counts?.truncated ? " Results cover a limited sample." : ""}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<ListState
				query={outcomes}
				label="retrieval outcomes"
				rows={1}
				rowClassName="h-20"
				isEmpty={false}
				empty={null}
			>
				{counts ? (
					<MetricGrid
						appearance="bounded"
						aria-label="Retrieval outcomes"
						columns={3}
					>
						<MetricItem
							label="Succeeded"
							value={formatCount(counts.succeeded)}
						/>
						<MetricItem label="Failed" value={formatCount(counts.failed)} />
						<MetricItem
							label="Could not verify"
							value={formatCount(counts.unknown)}
						/>
					</MetricGrid>
				) : null}
			</ListState>
		</PageSection>
	);
}
