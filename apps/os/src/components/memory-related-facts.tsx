import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { humanize } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";

export interface RelatedFact {
	id: string;
	title: string | null;
	body: string;
	confidence: number;
}

/** Facts one hop from `factId`, grouped by relation; click one to open it. */
export function MemoryRelatedFacts({
	factId,
	onOpen,
}: {
	factId: string;
	onOpen: (fact: RelatedFact) => void;
}) {
	const graph = useQuery(
		osQuery.memoryGraph.graph.traverse.queryOptions({
			input: { startFactId: factId, maxDepth: 1, maxNodes: 40 },
		}),
	);
	const byId = new Map((graph.data?.facts ?? []).map((f) => [f.factId, f]));
	const groups = new Map<string, RelatedFact[]>();
	for (const edge of graph.data?.edges ?? []) {
		const otherId =
			edge.sourceFactId === factId
				? edge.targetFactId
				: edge.targetFactId === factId
					? edge.sourceFactId
					: null;
		const other = otherId ? byId.get(otherId) : undefined;
		if (!other) continue;
		const list = groups.get(edge.relationType) ?? [];
		if (!list.some((f) => f.id === other.factId))
			list.push({
				id: other.factId,
				title: other.summary,
				body: other.content,
				confidence: other.confidence,
			});
		groups.set(edge.relationType, list);
	}

	return (
		<div className="grid gap-2">
			<Text weight="medium">Related</Text>
			{graph.isPending && <ListSkeleton rows={2} />}
			{graph.isError && (
				<LoadError
					title="Related facts are unavailable"
					error={graph.error}
					onRetry={() => void graph.refetch()}
				/>
			)}
			{graph.isSuccess && groups.size === 0 && (
				<Text tone="secondary">No related facts</Text>
			)}
			{[...groups].map(([relation, facts]) => (
				<div key={relation} className="grid gap-1">
					<Text tone="secondary">{humanize(relation)}</Text>
					{facts.map((fact) => (
						<Button
							key={fact.id}
							variant="ghost"
							multiline
							className="w-full min-w-0 justify-start text-left"
							onClick={() => onOpen(fact)}
						>
							<span className="line-clamp-2 wrap-anywhere">
								{fact.title ?? fact.body}
							</span>
						</Button>
					))}
				</div>
			))}
		</div>
	);
}
