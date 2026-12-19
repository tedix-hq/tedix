import { Graph } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Link } from "@/components/kumo/link";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	type KnowledgeLayout,
	type KnowledgeNodeType,
	layoutKnowledgeGraph,
} from "@/components/memory-knowledge-map-layout";
import { formatCount, humanize, sentenceCase } from "@/lib/format";
import { isAuthorizationError } from "@/lib/orpc-error";
import { tediKnowledgeMapQueryOptions } from "@/lib/query-options/memory";

/** `graph.visualization` caps `maxNodes` at 500 and `depth` at 5. */
const GRAPH_MAX_NODES = 60;
const GRAPH_DEPTH = 2;

const NODE_R = 6;

/** SVG has no text overflow; a label is clipped in data, not in CSS. */
function truncateLabel(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

const NODE_TYPE_CLASSES: Record<KnowledgeNodeType, string> = {
	tedi: "text-kumo-strong",
	domain: "text-kumo-info",
	skill: "text-kumo-success",
	knowledge_entry: "text-kumo-success",
	fact: "text-kumo-subtle",
	decision: "text-kumo-warning",
};

/**
 * The projection caveat carried by the read that produced these nodes.
 *
 * `meta` comes back WITH the visualization, so it describes the exact snapshot
 * drawn — a separate health read could describe a different moment. Null means
 * the map is current and needs no caveat.
 */
function graphFreshnessNote(
	meta:
		| {
				graphConfigured: boolean;
				graphHealthy: boolean;
				projectionState: "disabled" | "catching_up" | "ready" | "degraded";
				projectionReady: boolean;
				projectionReason: string | null;
				degraded: boolean;
				source: "neo4j" | "none";
		  }
		| null
		| undefined,
): string | null {
	if (!meta) return null;
	if (!meta.graphConfigured || meta.source === "none") {
		return "The memory map is turned off for this organization, so it is empty. That does not mean nothing was learned.";
	}
	if (meta.projectionState === "disabled") {
		return "The memory map is turned off, so this map is not a current view of memory.";
	}
	if (meta.projectionState === "catching_up" || !meta.projectionReady) {
		return `The memory map is still updating${
			meta.projectionReason ? ` (${meta.projectionReason})` : ""
		}, so recent facts may be missing from this map.`;
	}
	if (
		meta.projectionState === "degraded" ||
		meta.degraded ||
		!meta.graphHealthy
	) {
		return `The memory map is having problems${
			meta.projectionReason ? ` (${meta.projectionReason})` : ""
		}; treat this map as incomplete.`;
	}
	return null;
}

function KnowledgeMap({ layout }: { layout: KnowledgeLayout }) {
	if (layout.nodes.length === 0) return null;
	const byId = new Map(layout.nodes.map((node) => [node.id, node]));
	const endpoint = (id: string) => {
		const node = byId.get(id);
		return node
			? `${node.label} (${sentenceCase(node.type)}; ${id})`
			: `Not shown on this map (${id})`;
	};
	return (
		<div className="min-w-0 space-y-2">
			<Surface className="max-w-full overflow-x-auto p-1">
				<svg
					role="img"
					aria-label={`Knowledge map: ${layout.nodes.length} nodes, ${layout.edges.length} relationships`}
					viewBox={`0 0 ${layout.size} ${layout.size}`}
					width={layout.size}
					height={layout.size}
					className="max-w-none"
				>
					<title>Tedi knowledge map</title>
					<g className="text-kumo-subtle">
						{layout.edges.map((edge) => (
							<path
								key={edge.id}
								d={edge.path}
								data-relation={edge.type}
								fill="none"
								stroke="currentColor"
								strokeOpacity={0.25}
								strokeWidth={1}
							/>
						))}
					</g>
					{layout.nodes.map((node) => (
						<g
							key={node.id}
							className={NODE_TYPE_CLASSES[node.type]}
							data-node-type={node.type}
							data-ring={node.ring}
						>
							<title>{`${node.label} · ${humanize(node.type)}`}</title>
							<circle
								cx={node.x}
								cy={node.y}
								r={node.ring === 0 ? NODE_R + 2 : NODE_R}
								fill="currentColor"
								fillOpacity={0.22}
								stroke="currentColor"
								strokeOpacity={0.7}
							/>
							{node.ring <= 1 && (
								<text
									x={node.x}
									y={node.y - NODE_R - 5}
									fontSize={10}
									textAnchor="middle"
									fill="currentColor"
								>
									{truncateLabel(node.label, 22)}
								</text>
							)}
						</g>
					))}
				</svg>
			</Surface>
			<Collapsible>
				<CollapsibleDefaultTrigger className="min-h-11">
					Map details (text)
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<div
						role="region"
						aria-label="Knowledge map text"
						tabIndex={0}
						className="grid max-h-96 min-w-0 gap-3 overflow-y-auto rounded-md px-2 pb-2 wrap-anywhere focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus focus-visible:ring-inset"
					>
						<Text as="p" role="label" tone="secondary" className="m-0">
							Only nodes and relationships shown on this map are listed. IDs
							distinguish nodes with the same name.
						</Text>
						<div className="space-y-1">
							<Text as="h3" role="label" weight="medium" className="m-0">
								Nodes
							</Text>
							<ul
								aria-label="Map nodes"
								className="m-0 list-none space-y-2 p-0"
							>
								{layout.nodes.map((node) => (
									<li key={node.id}>
										<Text as="span" role="label">
											{endpoint(node.id)}
										</Text>
									</li>
								))}
							</ul>
						</div>
						<div className="space-y-1">
							<Text as="h3" role="label" weight="medium" className="m-0">
								Relationships
							</Text>
							{layout.edges.length > 0 ? (
								<ul
									aria-label="Map relationships"
									className="m-0 list-none space-y-2 p-0"
								>
									{layout.edges.map((edge) => (
										<li key={edge.id}>
											<Text as="span" role="label">
												{endpoint(edge.from)} →{" "}
												{sentenceCase(edge.type.toLowerCase())} →{" "}
												{endpoint(edge.to)}
											</Text>
										</li>
									))}
								</ul>
							) : (
								<Text as="p" role="label" tone="secondary" className="m-0">
									No resolved relationships in this layout.
								</Text>
							)}
						</div>
						{layout.unresolvedEdgeCount > 0 && (
							<Text as="p" role="label" tone="secondary" className="m-0">
								{formatCount(layout.unresolvedEdgeCount)} relationships were
								omitted from the layout. Their endpoint names and relationship
								details are not shown on this map.
							</Text>
						)}
					</div>
				</CollapsibleDefaultContent>
			</Collapsible>
		</div>
	);
}

function KnowledgeMapEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<Graph size={20} />
				</EmptyMedia>
				<EmptyTitle>Nothing to map yet</EmptyTitle>
				<EmptyDescription>
					The knowledge map draws this tedi&apos;s domains, consolidated
					knowledge, and the facts beneath them. It fills in as the tedi
					observes, learns, and links what it knows.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

export function MemoryKnowledgeMap({ tediId }: { tediId: string }) {
	const graph = useQuery({
		...tediKnowledgeMapQueryOptions(tediId, GRAPH_DEPTH, GRAPH_MAX_NODES),
		staleTime: 60_000,
	});

	const layout = useMemo(
		() =>
			layoutKnowledgeGraph(graph.data?.nodes ?? [], graph.data?.edges ?? []),
		[graph.data],
	);

	const freshness = graphFreshnessNote(graph.data?.meta);
	const graphRefused = isAuthorizationError(graph.error);
	const nodeCapReached = (graph.data?.nodes.length ?? 0) >= GRAPH_MAX_NODES;

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Knowledge map</SectionTitle>
					<SectionDescription>
						Connected topics this tedi remembers. Lessons the whole team shares
						are in <Link href="/brain">team memory</Link>.
					</SectionDescription>
				</SectionHeading>
				{graph.data ? (
					<Badge variant="secondary">{graph.data.nodes.length}</Badge>
				) : null}
			</SectionHeader>
			{graph.isPending && <ListSkeleton rows={1} rowClassName="h-48" />}
			{graph.isError && (
				<LoadError
					title={
						graphRefused
							? "The knowledge map is not readable with your access"
							: "The knowledge map is unavailable"
					}
					error={graph.error}
					onRetry={() => {
						void graph.refetch();
					}}
					retrying={graph.isFetching}
				/>
			)}
			{graph.data && layout.nodes.length === 0 && <KnowledgeMapEmpty />}
			{layout.nodes.length > 0 && (
				<>
					<KnowledgeMap layout={layout} />
					<Text as="p" role="label" tone="secondary" className="m-0">
						{formatCount(layout.nodes.length)} nodes ·{" "}
						{formatCount(layout.edges.length)} relationships · depth{" "}
						{GRAPH_DEPTH}.
						{nodeCapReached
							? ` The read hit its ${formatCount(GRAPH_MAX_NODES)}-node cap, so this is a subgraph, not the whole memory.`
							: ""}
						{layout.unresolvedEdgeCount > 0
							? ` ${formatCount(layout.unresolvedEdgeCount)} relationships point outside the drawn subgraph.`
							: ""}
					</Text>
				</>
			)}
			{freshness && (
				<Text as="p" role="label" tone="warning" className="m-0">
					{freshness}
				</Text>
			)}
		</PageSection>
	);
}
