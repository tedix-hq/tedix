import { useQuery } from "@tanstack/react-query";
import type {
	GetLessonEffectivenessResult,
	LessonEffectivenessVerdict,
} from "@tedix/api-contract/schemas/agent-session-lessons";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { MetricGrid } from "@/components/kumo/metric-grid";
import {
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { KumoTabs } from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { TelemetryStat } from "@/components/tool-telemetry";
import { formatCount, formatNumber } from "@/lib/format";
import { lessonEffectivenessQueryOptions } from "@/lib/query-options/work-operations";

const WEEK_CHOICES = [1, 2, 3, 4, 5, 6, 7, 8] as const;

export const VERDICT_LABELS: Record<LessonEffectivenessVerdict, string> = {
	helps: "Helping",
	no_better: "No better",
	insufficient: "Not enough sessions yet",
};

type Arm = GetLessonEffectivenessResult["overall"]["delivered"];

function perSession(arm: Arm): string {
	return arm.rate === null
		? "—"
		: formatNumber(arm.rate, { maximumFractionDigits: 2 });
}

function armText(arm: Arm): string {
	return `${perSession(arm)} per session (${formatCount(arm.corrections)} in ${formatCount(arm.sessions)})`;
}

export function LessonEffectiveness() {
	const [weeks, setWeeks] = useState(4);
	const query = useQuery({
		...lessonEffectivenessQueryOptions(weeks),
		staleTime: 60_000,
	});

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Do lessons reduce corrections?</SectionTitle>
					<SectionDescription>
						Corrections per session for sessions that received lessons, against
						the sessions held back without them.
					</SectionDescription>
				</SectionHeading>
				<SectionActions className="max-sm:w-full">
					<KumoTabs
						value={String(weeks)}
						onValueChange={(value) => setWeeks(Number(value))}
						className="w-full sm:w-auto"
						aria-label="Weeks measured"
						size="sm"
						tabs={WEEK_CHOICES.map((n) => ({
							value: String(n),
							label: `${n}w`,
						}))}
					/>
				</SectionActions>
			</SectionHeader>
			{query.isPending && <ListSkeleton rows={2} />}
			{query.isError && (
				<LoadError
					title="Lesson effectiveness could not be loaded"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			)}
			{query.data && <LessonEffectivenessBody data={query.data} />}
		</PageSection>
	);
}

export function LessonEffectivenessBody({
	data,
}: {
	data: GetLessonEffectivenessResult;
}) {
	const { overall, lessons } = data;
	return (
		<>
			<MetricGrid
				appearance="bounded"
				aria-label="Overall corrections"
				columns={2}
			>
				<TelemetryStat
					label="with lessons"
					value={armText(overall.delivered)}
				/>
				<TelemetryStat label="holdout" value={armText(overall.holdout)} />
			</MetricGrid>
			{data.truncated && (
				<Text tone="secondary" className="m-0">
					Only the most recent sessions were counted.
				</Text>
			)}
			{lessons.length === 0 ? (
				<Text tone="secondary" className="m-0">
					No learned lessons were delivered in this period.
				</Text>
			) : (
				<ul aria-label="Lessons" className="m-0 grid list-none gap-1 p-0">
					{lessons.map((lesson) => (
						<li
							key={lesson.topicKey}
							data-verdict={lesson.verdict}
							className="grid min-w-0 gap-0.5 px-3 py-1"
						>
							<div className="flex min-w-0 items-baseline justify-between gap-3">
								<Text as="span" tone="strong">
									{lesson.subjects.join(", ") || lesson.topicKey}
								</Text>
								<Text as="span">{VERDICT_LABELS[lesson.verdict]}</Text>
							</div>
							<Text as="span" tone="secondary" className="tabular-nums">
								With lesson {armText(lesson.delivered)} · holdout{" "}
								{armText(lesson.holdout)}
							</Text>
						</li>
					))}
				</ul>
			)}
		</>
	);
}
