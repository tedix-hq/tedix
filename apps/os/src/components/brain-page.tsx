import { getRouteApi, useLocation } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import type { MemoryHealth } from "@tedix/api-contract/schemas/memory-graph";
import { BrainSharedKnowledge } from "./brain-shared-knowledge";
import { FactLifecycleChart } from "./fact-lifecycle-chart";
import { MemoryBrowser } from "./memory-browser";
import { MemoryEntityList } from "./memory-entity-list";
import { MemoryMaintenanceTasks } from "./memory-maintenance-tasks";
import { MemoryEntityProposals } from "./memory-entity-proposals";
import { MemoryProducerQuality } from "./memory-producer-quality";
import { LoadError } from "@/components/kumo/alert";

import { MetricGrid } from "@/components/kumo/metric-grid";
import { PageShell } from "@/components/kumo/page-shell";
import { Text, type TextTone } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { MetricTile } from "@/components/metric-tile";
import {
	formatCount,
	formatPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import { MEMORY_PAGE_SIZE } from "@/lib/memory-browser";
import { getOsSurface } from "@/lib/os-surfaces";
import { memoryHealthQueryOptions } from "@/lib/query-options/memory";
import { AskMemoryApp } from "@/components/ask-memory-app";

type MemoryVital = {
	id: string;
	label: string;
	value: string;
	href?: string;
	tone?: TextTone;
};

function MemoryVitals({
	health,
	overview,
}: {
	health: MemoryHealth;
	overview: boolean;
}) {
	useOsFormattingPreferences();
	const provenanceId = useId();
	const reviewSize = Math.min(health.staleFacts, MEMORY_PAGE_SIZE);
	const stats: MemoryVital[] = [
		{
			id: "active-facts",
			label: "Facts",
			value: formatCount(health.activeFacts),
		},
		{
			id: "edges",
			label: "Connections",
			value: formatCount(health.totalEdges),
		},
		{ id: "domains", label: "Topics", value: formatCount(health.totalDomains) },
		{
			id: "avg-confidence",
			label: "Average confidence",
			value: formatPercent(health.avgConfidence),
		},
	];
	const reviews: MemoryVital[] = [
		{
			id: "open-gaps",
			label: "Open questions",
			value: formatCount(health.totalGaps),
			href: "/brain?tab=gaps",
		},
		{
			id: "stale-facts",
			label: "To review",
			value: reviewSize
				? `Review up to ${formatCount(reviewSize)}`
				: "Nothing to review",
			href: reviewSize ? "/brain?tab=stale" : undefined,
			tone: reviewSize ? "warning" : "strong",
		},
		{
			id: "contradictions",
			label: "Conflicts",
			value: formatCount(health.contradictions),
			href: "/brain?tab=contradictions",
			tone: health.contradictions > 0 ? "error" : "strong",
		},
		{
			id: "curiosity",
			label: "To explore",
			value: `${formatCount(health.curiosityQueue.queued)} waiting · ${formatCount(health.curiosityQueue.exploring)} in progress`,
			href: "/brain?tab=curiosity",
		},
	];
	return (
		<div className="grid gap-2">
			<Text
				id={provenanceId}
				role="label"
				tone="secondary"
				className="m-0"
				data-slot="metric-provenance"
			>
				Right now, across the organization, including memories from chats you
				cannot open
			</Text>
			<MetricGrid appearance="bounded" aria-label="Memory overview" columns={4}>
				{(overview ? reviews : stats).map((vital) => (
					<MetricTile
						key={vital.id}
						data-vital={vital.id}
						sharedProvenanceId={provenanceId}
						tile={{
							state: "measured",
							window: "now",
							source: "memory health",
							label: vital.label,
							value: vital.value,
							href: vital.href,
						}}
						valueTone={vital.tone}
					/>
				))}
			</MetricGrid>
		</div>
	);
}

const brainRoute = getRouteApi("/_session/_tenant/brain");

export function BrainPage() {
	const surface = getOsSurface("brain");
	const routeSearch = brainRoute.useSearch();
	const hash = useLocation({ select: (location) => location.hash });
	const search = hash.startsWith("lesson-")
		? { ...routeSearch, tab: "rules" as const, detail: hash.slice(7) }
		: routeSearch;
	const navigate = brainRoute.useNavigate();
	const overview = search.tab === "observations";
	const reports = search.tab === "health";
	const health = useQuery({
		...memoryHealthQueryOptions(),
		staleTime: 60_000,
		enabled: overview || reports,
	});
	// Let the empty list explain what will appear before the first fact.
	const empty =
		health.data !== undefined &&
		!health.data.totalFacts &&
		!health.data.totalEdges &&
		!health.data.totalGaps &&
		!health.data.totalOpinions &&
		!health.data.curiosityQueue.queued &&
		!health.data.curiosityQueue.exploring;
	return (
		<PageShell title={surface.label} description={surface.description}>
			<AskMemoryApp />
			<MemoryBrowser
				summary={
					(overview || reports) && (
						<>
							{health.isPending && (
								<div role="status" aria-label="Loading memory overview">
									<ListSkeleton rows={1} rowClassName="h-48" />
								</div>
							)}
							{health.isError && (
								<LoadError
									title="Memory health is unavailable"
									error={health.error}
									onRetry={() => void health.refetch()}
									retrying={health.isFetching}
								/>
							)}
							{!empty && health.data && (
								<MemoryVitals health={health.data} overview={overview} />
							)}
						</>
					)
				}
				search={search}
				onSearch={(patch) =>
					void navigate({
						search: { ...search, ...patch },
						hash: "",
						replace: patch.tab === undefined,
						resetScroll: false,
					})
				}
			/>
			{reports && !empty && (
				<>
					<MemoryMaintenanceTasks />
					<FactLifecycleChart />
					<MemoryProducerQuality />
				</>
			)}
			{search.tab === "knowledge" && (
				<>
					<BrainSharedKnowledge />
					<MemoryEntityProposals />
					<MemoryEntityList />
				</>
			)}
		</PageShell>
	);
}
