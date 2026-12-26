import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { humanize } from "@/lib/format";
import { relatedRecordsNote } from "@/lib/memory-related-note";
import { osQuery } from "@/lib/os-query-options";

export function MemorySimilarDecisions({ decisionId }: { decisionId: string }) {
	const similar = useQuery(
		osQuery.memoryGraph.graph.similarDecisions.queryOptions({
			input: { decisionId, topK: 5 },
		}),
	);
	const degraded = similar.isSuccess && similar.data.meta?.degraded;
	const unavailable = similar.isError || degraded;
	const decisions = unavailable ? [] : (similar.data?.decisions ?? []);
	const note = !similar.isError && relatedRecordsNote(similar.data?.meta);
	if (note) return <Text tone="secondary">{note}</Text>;

	return (
		<section className="grid gap-2">
			<Text as="h3" weight="medium" className="m-0">
				Similar decisions
			</Text>
			{similar.isPending && (
				<div role="status" aria-label="Loading similar decisions">
					<ListSkeleton rows={2} />
				</div>
			)}
			{unavailable && (
				<LoadError
					title="Similar decisions are unavailable"
					help={
						degraded
							? "The decision index is temporarily unavailable. Try again shortly."
							: undefined
					}
					error={similar.error}
					onRetry={() => void similar.refetch()}
					retrying={similar.isFetching}
				/>
			)}
			{similar.isSuccess && !unavailable && decisions.length === 0 && (
				<Text tone="secondary">No similar decisions found.</Text>
			)}
			{decisions.length > 0 && (
				<ul className="m-0 grid list-none gap-2 p-0">
					{decisions.map(({ decisionId, action, outcomeStatus }) => (
						<li key={decisionId} className="grid gap-0.5">
							<Link
								href={`/brain?tab=decisions&detail=${encodeURIComponent(decisionId)}`}
								className="w-fit wrap-anywhere"
							>
								{action || "Open decision"}
							</Link>
							<Text as="span" role="caption" tone="secondary">
								Outcome: {humanize(outcomeStatus)}
							</Text>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
