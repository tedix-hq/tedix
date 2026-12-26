import { useQuery } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { formatCount, formatPercent } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { formatDurationMs } from "@/lib/time";

const WINDOW_DAYS = 30;

function TypicalRunSkeleton() {
	return (
		<div role="status" aria-label="Loading typical run">
			<MetricGrid aria-hidden="true" columns={3}>
				{[0, 1, 2].map((index) => (
					<div
						key={index}
						data-slot="metric-item"
						className="grid min-w-0 content-start gap-2 bg-kumo-base px-4 py-3"
					>
						<Skeleton className="h-4 w-20" />
						<Skeleton className="h-6 w-16" />
					</div>
				))}
			</MetricGrid>
		</div>
	);
}

/** Outside-view estimate of a typical run, from this tedi's past episodes. */
export function SkillTypicalRun({ skill }: { skill: SkillEntry }) {
	const tediId = skill.tediId;
	const slug = skill.slug;
	const estimate = useQuery({
		...osQuery.flywheelHealth.getReferenceClassEstimate.queryOptions({
			input: {
				tediId: tediId ?? "",
				taskType: `skill:${slug ?? ""}`,
				windowDays: WINDOW_DAYS,
			},
		}),
		enabled: Boolean(tediId && slug),
	});
	if (!tediId || !slug) return null;
	const data = estimate.data;
	return (
		<PageSection aria-labelledby="skill-typical-run-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="skill-typical-run-title">
						What a typical run looks like
					</SectionTitle>
					<SectionDescription>
						Based on this skill's finished episodes in the past {WINDOW_DAYS}{" "}
						days. A guide from past runs, not a promise.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{estimate.isPending ? (
				<TypicalRunSkeleton />
			) : estimate.isError ? (
				<Alert
					variant="destructive"
					title="Could not read the estimate."
					action={
						<Button
							type="button"
							variant="outline"
							onClick={() => void estimate.refetch()}
							disabled={estimate.isFetching}
							aria-busy={estimate.isFetching}
						>
							{estimate.isFetching ? "Trying again…" : "Try again"}
						</Button>
					}
				/>
			) : !data ? (
				<Text role="body" tone="secondary" className="m-0">
					Could not read the estimate.
				</Text>
			) : data.verdict === "insufficient_data" ? (
				<Text role="body" tone="secondary" className="m-0">
					Not enough finished episodes yet ({formatCount(data.episodeCount)} so
					far; at least 3 are needed).
				</Text>
			) : (
				<MetricGrid appearance="bounded" aria-label="Typical run" columns={3}>
					<MetricItem
						label="Typical time"
						value={formatDurationMs(data.durationMs.median) ?? "—"}
						description={
							data.durationMs.p80 == null
								? undefined
								: `Most runs finish within ${formatDurationMs(data.durationMs.p80)}.`
						}
					/>
					<MetricItem
						label="Success rate"
						value={formatPercent(data.successRate)}
					/>
					<MetricItem label="Episodes" value={formatCount(data.episodeCount)} />
				</MetricGrid>
			)}
		</PageSection>
	);
}
