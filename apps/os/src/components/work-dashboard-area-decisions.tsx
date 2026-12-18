import { useQuery } from "@tanstack/react-query";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { useMemo } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import { useDeckInbox } from "@/lib/shared-deck-inbox";
import { useCardSchedule } from "@/lib/use-card-schedule";
import { projectDecisionDeck } from "./decision-deck-projection";
import { WorkListSkeleton, WorkReadFailure } from "./work-surface-primitives";

const UNNAMED_AREA = "Unnamed area";

const DECK_CONFIG = DecisionDeckConfigSchema.parse({
	version: 1,
	cardLayout: "compact",
	gamification: false,
	limit: 100,
});

/** How many open decisions wait in each area, most first. */
export function AreaDecisions({
	refreshMs,
	selected,
	onSelect,
}: {
	refreshMs: number;
	selected: string | undefined;
	onSelect: (projectId: string | undefined) => void;
}) {
	const decisions = useDeckInbox(DECK_CONFIG, "deck", refreshMs);
	const projects = useQuery(projectListQueryOptions(100));
	const { now, timeZone } = useCardSchedule();
	const { requests, work, factoryCards, factoryWaiting, approvals } = decisions;
	const runtime = approvals.data;
	const counts = useMemo(() => {
		const { rows } = projectDecisionDeck({
			config: DECK_CONFIG,
			mode: "decide",
			decisions: {
				requests,
				work,
				approvals: { data: runtime },
				factoryCards,
				factoryWaiting,
			},
			history: [],
			learningModel: undefined,
			now,
			timeZone,
		});
		const names = new Map(
			(projects.data?.data ?? []).map((row) => [row.id, row.name]),
		);
		const byArea = new Map<string, { area: string; count: number }>();
		for (const row of rows) {
			const entry = byArea.get(row.project) ?? {
				area: names.get(row.project) ?? UNNAMED_AREA,
				count: 0,
			};
			entry.count += 1;
			byArea.set(row.project, entry);
		}
		return [...byArea]
			.map(([id, { area, count }]) => ({ id, area, count }))
			.sort((a, b) => b.count - a.count || a.area.localeCompare(b.area));
	}, [
		requests,
		work,
		runtime,
		factoryCards,
		factoryWaiting,
		projects.data,
		now,
		timeZone,
	]);
	if (projects.isPending && (counts.length > 0 || decisions.pending))
		return <WorkListSkeleton rows={3} label="Reading open decisions" />;
	if (counts.length === 0) {
		if (decisions.failed)
			return (
				<WorkReadFailure
					title="Open decisions could not be loaded"
					onRetry={() => decisions.refetch()}
				/>
			);
		if (decisions.pending)
			return <WorkListSkeleton rows={3} label="Reading open decisions" />;
		return <Text tone="secondary">No open decisions in any area.</Text>;
	}
	return (
		<ul className="grid gap-1" data-area-decisions>
			{counts.map(({ id, area, count }) => (
				<li key={id}>
					<Button
						type="button"
						variant="ghost"
						multiline
						aria-pressed={selected === id}
						onClick={() => onSelect(selected === id ? undefined : id)}
						className="w-full justify-between gap-2 px-2 text-start aria-pressed:bg-kumo-tint"
					>
						<Text>{area}</Text>
						<Badge variant="warning">{count}</Badge>
					</Button>
				</li>
			))}
		</ul>
	);
}
