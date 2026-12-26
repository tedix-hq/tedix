import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import type { osApi } from "@/lib/api";
import { relatedRecordsNote } from "@/lib/memory-related-note";
import { osQuery } from "@/lib/os-query-options";

type CausalChain = Awaited<
	ReturnType<typeof osApi.memoryGraph.graph.causalChain>
>;

function upstreamNodes(chain: CausalChain) {
	const nodes = new Map(chain.nodes.map((node) => [node.id, node]));
	const upstream = new Map<string, string[]>();
	for (const { source, target, relationType } of chain.edges) {
		if (relationType !== "informed_by" && relationType !== "preceded_by")
			continue;
		const targets = upstream.get(source) ?? [];
		targets.push(target);
		upstream.set(source, targets);
	}

	const visited = new Set([chain.decisionId]);
	const queue = [chain.decisionId];
	const result: CausalChain["nodes"] = [];
	for (const id of queue) {
		for (const target of upstream.get(id) ?? []) {
			const node = nodes.get(target);
			if (!node || visited.has(target)) continue;
			visited.add(target);
			queue.push(target);
			result.push(node);
		}
	}
	return result;
}

export function MemoryCausalChain({ decisionId }: { decisionId: string }) {
	const chain = useQuery(
		osQuery.memoryGraph.graph.causalChain.queryOptions({
			input: { decisionId },
		}),
	);
	const unavailable = chain.data?.meta?.degraded;
	const nodes = chain.data && !unavailable ? upstreamNodes(chain.data) : [];
	// Similar decisions, shown alongside, says why once for both.
	if (!chain.isError && relatedRecordsNote(chain.data?.meta)) return null;
	return (
		<section className="grid gap-2">
			<Text as="h3" weight="medium" className="m-0">
				What led to this
			</Text>
			{chain.isPending && (
				<div role="status" aria-label="Loading what led to this">
					<ListSkeleton rows={2} />
				</div>
			)}
			{(chain.isError || unavailable) && (
				<LoadError
					title="Could not load what led to this"
					error={chain.error}
					onRetry={() => void chain.refetch()}
					retrying={chain.isFetching}
				/>
			)}
			{chain.isSuccess && !unavailable && nodes.length === 0 && (
				<Text tone="secondary">
					No preceding facts or decisions are linked.
				</Text>
			)}
			{nodes.length > 0 && (
				<ul className="m-0 grid list-none gap-2 p-0">
					{nodes.map((node) => (
						<li key={node.id} className="grid gap-0.5">
							<Text as="span" role="caption" tone="secondary">
								{node.type === "fact" ? "Fact" : "Decision"}
							</Text>
							<Link
								href={`/brain?tab=${node.type === "fact" ? "observations" : "decisions"}&detail=${encodeURIComponent(node.id)}`}
								className="w-fit wrap-anywhere"
							>
								{node.label ||
									(node.type === "fact" ? "Open fact" : "Open decision")}
							</Link>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
