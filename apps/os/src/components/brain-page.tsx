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
import {
	Page,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
} from "@/components/kumo/page";
import { Text, type TextTone } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { MetricTile } from "@/components/metric-tile";
import {
	formatCount,
	formatRatioPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import { MEMORY_PAGE_SIZE } from "@/lib/memory-browser";
import { getOsSurface } from "@/lib/os-navigation";
import { memoryHealthQueryOptions } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import { ASK_MEMORY_ENTRY } from "@tedix/api-contract/schemas/memory-graph";

type MemoryVital = {
	id: string;
	label: string;
	value: string;
	href?: string;
	tone?: TextTone;
};

function MemoryVitals({ health }: { health: MemoryHealth }) {
	useOsFormattingPreferences();
	const provenanceId = useId();
	const reviewSize = Math.min(health.staleFacts, MEMORY_PAGE_SIZE);
	const vitals: MemoryVital[] = [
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
			value: formatRatioPercent(health.avgConfidence),
		},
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
				role="caption"
				tone="secondary"
				className="m-0"
				data-slot="metric-provenance"
			>
				Right now, across the organization
			</Text>
			<MetricGrid aria-label="Memory overview" columns={4}>
				{vitals.map((vital) => (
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
	const organizationId = useOsOperationalContext().data?.organization.id;
	const routeSearch = brainRoute.useSearch();
	const hash = useLocation({ select: (location) => location.hash });
	const search = hash.startsWith("lesson-")
		? { ...routeSearch, tab: "rules" as const, detail: hash.slice(7) }
		: routeSearch;
	const navigate = brainRoute.useNavigate();
	const health = useQuery({ ...memoryHealthQueryOptions(), staleTime: 60_000 });
	return (
		<Page width="xl">
			<PageHeader>
				<PageHeading>
					<PageTitle>{surface.label}</PageTitle>
					<PageDescription>{surface.description}</PageDescription>
				</PageHeading>
			</PageHeader>
			{organizationId && (
				<WorkspaceAppRenderer
					manifest={{
						entry: ASK_MEMORY_ENTRY,
						capabilities: [],
						config: { organizationId },
					}}
				/>
			)}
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
			{health.data && <MemoryVitals health={health.data} />}
			<FactLifecycleChart />
			<MemoryProducerQuality />
			<MemoryMaintenanceTasks />
			<MemoryBrowser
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
			<BrainSharedKnowledge />
			<MemoryEntityList />
			<MemoryEntityProposals />
		</Page>
	);
}
