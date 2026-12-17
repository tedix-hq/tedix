import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Badge } from "@/components/kumo/badge";
import { Meter } from "@/components/kumo/meter";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import {
	workItemState,
	type WorkItemState,
} from "@/components/work-item-state";
import { useOsFormattingPreferences } from "@/lib/format";
import {
	workItemDetailQueryOptions,
	workItemListQueryOptions,
	workItemsReadinessQueryOptions,
} from "@/lib/query-options/work";
import { workMapQueryOptions } from "@/lib/query-options/work-operations";
import { formatDateTime } from "@/lib/time";
import { useNow } from "@/lib/use-now";
import { paceLabel } from "@/lib/work-dashboard-metrics";
import type { WorkWave } from "@/lib/work-wave-bars";
import { WaveChart } from "@/lib/work-wave-chart";

/** Typed text shorter than this lists the project's tasks instead of searching. */
const TASK_SEARCH_MIN = 2;

/** Tasks to offer for attaching: the project's own, or a title search across the organization. */
export function useTaskOptions(
	projectId: string | null,
	search: string,
	attached: ReadonlySet<string>,
) {
	const text = search.trim();
	const searching = text.length >= TASK_SEARCH_MIN;
	const tasks = useQuery(
		workItemListQueryOptions({
			limit: 20,
			...(searching ? { titleContains: text } : {}),
			...(!searching && projectId ? { projectId } : {}),
		}),
	);
	return {
		options: (tasks.data?.data ?? [])
			.filter((item) => !attached.has(item.id))
			.map((item) => ({ value: item.id, label: item.title })),
		isPending: tasks.isPending,
		isError: tasks.isError,
		refetch: tasks.refetch,
	};
}

/** Titles of the attached tasks on this page, read one by one (the page is bounded). */
export function useTaskTitles(ids: readonly string[]) {
	const reads = useQueries({
		queries: ids.map((id) => workItemDetailQueryOptions(id)),
	});
	return new Map(
		ids.map(
			(id, index) =>
				[
					id,
					{
						title: reads[index]?.data?.workItem?.title ?? null,
						disposition: reads[index]?.data?.workItem?.disposition,
					},
				] as const,
		),
	);
}

/** Each item's state, from the disposition, Work map Attempt and readiness its own page reads. */
export function useTaskStates(
	items: ReadonlyMap<
		string,
		{ disposition: Parameters<typeof workItemState>[0]["disposition"] }
	>,
) {
	const ids = [...items.keys()];
	const map = useQuery(workMapQueryOptions(12));
	const readiness = useQuery({
		...workItemsReadinessQueryOptions(ids),
		enabled: ids.length > 0,
	});
	const attempts = new Map(
		(map.data?.items ?? []).map((item) => [item.id, item.attemptState]),
	);
	const checks = new Map(
		(readiness.data?.data ?? []).map((row) => [row.workItem.id, row.readiness]),
	);
	return new Map<string, WorkItemState | null>(
		ids.map((id) => [
			id,
			workItemState({
				disposition: items.get(id)?.disposition,
				attemptState: attempts.get(id),
				readiness: checks.get(id),
			}),
		]),
	);
}

/** Finished of total (cancelled apart) and pace, computed like the Engineering dashboard. */
export function EpicProgress({
	waves,
	openedAt,
	target,
}: {
	waves: readonly WorkWave[];
	openedAt: string;
	target: string | null;
}) {
	const cancelled = waves.filter(
		(wave) => wave.disposition === "cancelled",
	).length;
	const finished = waves.filter(
		(wave) => wave.disposition === "completed",
	).length;
	const total = waves.length - cancelled;
	const percent = total ? Math.round((finished / total) * 100) : 0;
	const pace = target ? paceLabel(openedAt, target, percent, Date.now()) : null;
	return (
		<PageSection aria-label="Progress" data-epic-progress>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<Text role="body">
					{total ? `${finished} of ${total} finished` : "No Work linked yet"}
					{cancelled ? ` · ${cancelled} cancelled` : ""}
				</Text>
				{pace && <Badge variant={pace.variant}>{pace.label}</Badge>}
			</div>
			<Meter label="Work group progress" hideLabel value={percent} />
		</PageSection>
	);
}

export function EpicTimeline({ waves }: { waves: readonly WorkWave[] }) {
	const formatting = useOsFormattingPreferences();
	const formatDate = useMemo(
		() => (timestamp: number) =>
			formatDateTime(
				timestamp,
				{ dateStyle: "medium", timeStyle: "short" },
				formatting.locale ?? undefined,
			),
		[formatting],
	);
	const ongoing = waves.some(
		(wave) =>
			wave.startedAt && !wave.endedAt && wave.disposition === "accepted",
	);
	const now = useNow(ongoing, 60_000);
	return (
		<PageSection aria-label="Work Item timeline">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Work Item timeline</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			{waves.some((wave) => wave.startedAt) ? (
				<WaveChart
					waves={waves}
					now={ongoing ? now : 0}
					label="Work Item timelines"
					formatDate={formatDate}
				/>
			) : (
				<Text tone="secondary">
					The timeline shows linked Work Items once they start.
				</Text>
			)}
		</PageSection>
	);
}
