import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type {
	MemoryEntityResolutionDecisionSchema,
	MemoryEntitySchema,
} from "@tedix/api-contract/contracts/memory-entities";
import type { z } from "zod";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

type Entity = z.infer<typeof MemoryEntitySchema>;

const DELETED_ENTITY = "Deleted entity";

const MERGE_STATUS: Record<
	z.infer<typeof MemoryEntityResolutionDecisionSchema>["status"],
	{ label: string; variant: BadgeVariant }
> = {
	proposed: { label: "Proposed", variant: "secondary" },
	accepted: { label: "Merged", variant: "primary" },
	rejected: { label: "Rejected", variant: "error" },
};

function MergeCandidate({
	source,
	target,
	matchedBy,
	onDismiss,
}: {
	source: Entity;
	target: Entity;
	matchedBy: "canonical" | "alias";
	onDismiss: () => void;
}) {
	const [decisionId] = useState(() => crypto.randomUUID());
	const queryClient = useQueryClient();
	const match = matchedBy === "canonical" ? "Exact name" : "Confirmed alias";
	const proposal = useMutation({
		...osQuery.memoryEntities.proposeResolution.mutationOptions(),
		onSuccess: async () => {
			toast.success("Merge proposed");
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQuery.memoryEntities.listEntityMergeHistory.key(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQuery.memoryEntities.listResolutionProposals.key(),
				}),
			]);
		},
		onError: (error) =>
			toast.error("Could not propose the merge", {
				description: errorMessage(error),
			}),
	});

	return (
		<li className="grid gap-1">
			<Text className="wrap-anywhere">{target.displayName}</Text>
			<Text role="caption" tone="secondary" className="wrap-anywhere">
				{match}
			</Text>
			<div className="flex flex-wrap gap-2">
				<Button
					size="sm"
					disabled={proposal.isPending || proposal.isSuccess}
					aria-label={`Propose merge into ${target.displayName}`}
					onClick={() =>
						proposal.mutate({
							operation: "merge_entities",
							decisionId,
							clientProposalKey: decisionId,
							sourceEntityId: source.id,
							targetEntityId: target.id,
							confidence: 1,
							rationale: `${match} for “${source.displayName}”.`,
						})
					}
				>
					{proposal.isSuccess
						? "Merge proposed"
						: "Propose merge into this entity"}
				</Button>
				<Button
					size="sm"
					variant="secondary"
					disabled={proposal.isPending}
					onClick={onDismiss}
				>
					Dismiss for now
				</Button>
			</div>
		</li>
	);
}

export function MemoryEntityMergeReview({
	entity,
	dismissed,
	onDismiss,
}: {
	entity: Entity;
	dismissed: ReadonlySet<string>;
	onDismiss: (pair: string) => void;
}) {
	const history = useInfiniteQuery(
		osQuery.memoryEntities.listEntityMergeHistory.infiniteOptions({
			input: (cursor: string | undefined) => ({
				entityId: entity.id,
				limit: 25,
				cursor,
			}),
			initialPageParam: undefined as string | undefined,
			getNextPageParam: (page) => page.nextCursor ?? undefined,
		}),
	);
	const isActive = entity.status === "active";
	const { fetchNextPage, hasNextPage, isFetching, isSuccess } = history;
	const historyComplete = isSuccess && !hasNextPage;
	useEffect(() => {
		if (isActive && isSuccess && hasNextPage && !isFetching) {
			void fetchNextPage({ cancelRefetch: false });
		}
	}, [fetchNextPage, hasNextPage, isActive, isFetching, isSuccess]);
	const candidates = useQuery(
		osQuery.memoryEntities.listCandidates.queryOptions({
			input: {
				surface: entity.normalizedName,
				entityType: entity.entityType,
				limit: 25,
			},
			enabled: isActive,
		}),
	);
	const decisions = history.data?.pages.flatMap((page) => page.proposals) ?? [];
	const pending = new Set(
		decisions.flatMap(({ decision }) =>
			decision.status === "proposed"
				? [decision.sourceEntityId, decision.targetEntityId]
				: [],
		),
	);
	const candidatesReady = candidates.isSuccess && historyComplete;
	const matches = (candidatesReady ? candidates.data.candidates : [])
		.map((match) => ({
			...match,
			pair: [entity.id, match.entity.id].sort().join(":"),
		}))
		.filter(
			(match) =>
				match.entity.id !== entity.id &&
				!pending.has(match.entity.id) &&
				!dismissed.has(match.pair),
		);
	return (
		<div className="grid gap-4">
			{isActive && (
				<section aria-label="Possible duplicates" className="grid gap-2">
					<Text weight="medium">Possible duplicates</Text>
					{!candidatesReady && !candidates.isError && !history.isError && (
						<div role="status" aria-label="Loading possible duplicates">
							<ListSkeleton rows={2} rowClassName="h-20" />
						</div>
					)}
					{candidates.isError && (
						<LoadError
							title="Possible duplicates are unavailable"
							error={candidates.error}
							onRetry={() => void candidates.refetch()}
							retrying={candidates.isFetching}
						/>
					)}
					{candidatesReady && matches.length === 0 && (
						<Text tone="secondary">No more candidates to review.</Text>
					)}
					<ul className="m-0 grid list-none gap-3 p-0">
						{matches.map((match) => (
							<MergeCandidate
								key={match.pair}
								source={entity}
								target={match.entity}
								matchedBy={match.matchedBy}
								onDismiss={() => onDismiss(match.pair)}
							/>
						))}
					</ul>
				</section>
			)}
			<section aria-label="Merge history" className="grid gap-2">
				<Text weight="medium">Merge history</Text>
				{history.isPending && (
					<div role="status" aria-label="Loading merge history">
						<ListSkeleton rows={2} rowClassName="h-6" />
					</div>
				)}
				{history.isError && (
					<LoadError
						title="Merge history is unavailable"
						error={history.error}
						onRetry={() => void history.refetch()}
						retrying={history.isFetching}
					/>
				)}
				{history.isSuccess && decisions.length === 0 && (
					<Text tone="secondary">No merge proposals yet.</Text>
				)}
				<ul className="m-0 grid list-none gap-2 p-0">
					{decisions.map(({ decision, currentEntity, candidateEntity }) => (
						<li key={decision.id} className="flex flex-wrap items-center gap-2">
							<Badge variant={MERGE_STATUS[decision.status].variant}>
								{MERGE_STATUS[decision.status].label}
							</Badge>
							<Text className="wrap-anywhere">
								{currentEntity?.displayName ?? DELETED_ENTITY} →{" "}
								{candidateEntity?.displayName ?? DELETED_ENTITY}
							</Text>
							<Text role="caption" tone="secondary">
								{decision.rationale}
							</Text>
						</li>
					))}
				</ul>
				{!isActive && hasNextPage && (
					<div>
						<Button
							size="sm"
							variant="secondary"
							disabled={history.isFetchingNextPage}
							onClick={() => void history.fetchNextPage()}
						>
							Show more
						</Button>
					</div>
				)}
			</section>
		</div>
	);
}
