import { useQueries } from "@tanstack/react-query";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { useMemo } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { isNotFoundError } from "@/lib/orpc-error";
import { projectDetailQueryOptions } from "@/lib/query-options/projects";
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
	const { now, timeZone } = useCardSchedule();
	const { requests, work, factoryCards, factoryWaiting, approvals } = decisions;
	const runtime = approvals.data;
	const countsByArea = useMemo(() => {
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
		const byArea = new Map<string, number>();
		for (const row of rows) {
			byArea.set(row.project, (byArea.get(row.project) ?? 0) + 1);
		}
		return byArea;
	}, [requests, work, runtime, factoryCards, factoryWaiting, now, timeZone]);
	const projectIds = [...countsByArea.keys()].filter(
		// The deck also groups cards that have no project.
		(id) => id !== "Unfiled" && id !== "Organization",
	);
	const projects = useQueries({
		queries: projectIds.map(projectDetailQueryOptions),
	});
	const failedProjects = projects.filter(
		(project) => project.isError && !isNotFoundError(project.error),
	);
	if (failedProjects.length > 0)
		return (
			<WorkReadFailure
				title="Area names could not be loaded"
				error={failedProjects[0]?.error}
				onRetry={() =>
					Promise.all(failedProjects.map((project) => project.refetch()))
				}
				retrying={failedProjects.some((project) => project.isFetching)}
			/>
		);
	if (projects.some((project) => project.isPending))
		return <WorkListSkeleton rows={3} label="Reading open decisions" />;
	if (countsByArea.size === 0) {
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
	const names = new Map(
		projects.flatMap(({ data }) => (data ? [[data.id, data.name]] : [])),
	);
	const counts = Array.from(countsByArea, ([id, count]) => ({
		id,
		area: names.get(id) ?? UNNAMED_AREA,
		count,
	})).sort((a, b) => b.count - a.count || a.area.localeCompare(b.area));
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
