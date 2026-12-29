import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { z } from "zod";
import type { MemoryEntityResolutionProposalSchema } from "@tedix/api-contract/contracts/memory-entities";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { SectionTitle } from "@/components/kumo/page";
import { CopyableId } from "@/components/kumo/page-shell";
import { toast } from "@/components/kumo/toast";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { useWorkPrincipalNames } from "@/components/work-operations-shared";
import { formatPercent } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type Proposal = z.infer<typeof MemoryEntityResolutionProposalSchema>;

function ProposalCard({
	proposal,
	names,
}: {
	proposal: Proposal;
	names: ReadonlyMap<string, string>;
}) {
	const queryClient = useQueryClient();
	const [note, setNote] = useState("");
	const { decision, mention, candidateEntity, currentEntity } = proposal;
	const isMerge = decision.operation === "merge_entities";
	const proposerName = names.get(
		`${decision.proposedByType}:${decision.proposedById}`,
	);
	const review = useMutation({
		...osQuery.memoryEntities.reviewResolution.mutationOptions(),
		onError: (error) =>
			toast.error("Could not save the review", {
				description: errorMessage(error, "Try again."),
			}),
		onSuccess: async (_result, input) => {
			toast.success(
				input.outcome === "accept" ? "Proposal accepted" : "Proposal rejected",
			);
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQuery.memoryEntities.listResolutionProposals.key(),
				}),
				isMerge &&
					queryClient.invalidateQueries({
						queryKey: osQuery.memoryEntities.listEntityMergeHistory.key(),
					}),
			]);
		},
	});
	const submit = (outcome: "accept" | "reject") =>
		review.mutate(
			outcome === "accept"
				? {
						decisionId: decision.id,
						expectedDecisionVersion: decision.version,
						outcome,
						reviewRationale: note.trim(),
						resolutionId: crypto.randomUUID(),
					}
				: {
						decisionId: decision.id,
						expectedDecisionVersion: decision.version,
						outcome,
						reviewRationale: note.trim(),
					},
		);
	const blocked = note.trim() === "" || review.isPending;
	return (
		<li className="grid gap-2 border-b border-kumo-hairline pb-4">
			<div className="flex flex-wrap items-center gap-2">
				<Badge>{decision.operation.replaceAll("_", " ")}</Badge>
				<Text role="caption">
					{!isMerge && `${formatPercent(decision.confidence)} confidence · `}
					{proposerName ? (
						`Proposed by ${proposerName}`
					) : (
						<>
							Proposer{" "}
							<CopyableId value={decision.proposedById} label="proposer ID" />
						</>
					)}
				</Text>
			</div>
			<Text className="wrap-anywhere">
				{isMerge
					? (currentEntity?.displayName ?? "An unknown entity")
					: mention
						? `“${mention.surfaceForm}”`
						: "A mention"}{" "}
				→ {candidateEntity?.displayName ?? "an unknown entity"}
				{!isMerge && currentEntity
					? ` (now linked to ${currentEntity.displayName})`
					: ""}
			</Text>
			<Text tone="secondary" className="wrap-anywhere">
				{decision.rationale}
			</Text>
			<Input
				aria-label={`Review note for ${decision.id}`}
				placeholder={
					isMerge
						? "Why reject this merge proposal?"
						: "Why accept or reject this?"
				}
				value={note}
				onChange={(event) => setNote(event.target.value)}
			/>
			<div className="flex gap-2">
				{!isMerge && (
					<Button disabled={blocked} onClick={() => submit("accept")}>
						Accept
					</Button>
				)}
				<Button
					variant="secondary"
					disabled={blocked}
					onClick={() => submit("reject")}
				>
					Reject
				</Button>
			</div>
		</li>
	);
}

/** Pending entity-resolution proposals, for an owner or admin to accept or reject. */
export function MemoryEntityProposals() {
	const context = useOsOperationalContext().data;
	const names = useWorkPrincipalNames(context?.organization.id);
	// Only the people who decide these proposals may read them.
	const canReview =
		context?.authority.role === "owner" ||
		context?.authority.role === "admin" ||
		context?.authority.permissions?.includes("platform:admin") === true;
	const proposals = useQuery({
		...osQuery.memoryEntities.listResolutionProposals.queryOptions({
			input: { limit: 25 },
		}),
		enabled: canReview,
	});
	if (!canReview) return null;
	if (proposals.isPending)
		return (
			<div role="status" aria-label="Loading suggested changes">
				<ListSkeleton rows={2} />
			</div>
		);
	if (proposals.isError)
		return (
			<LoadError
				title="Suggested changes are unavailable"
				error={proposals.error}
				onRetry={() => void proposals.refetch()}
				retrying={proposals.isFetching}
			/>
		);
	return (
		<section aria-label="Suggested changes to entities" className="grid gap-3">
			<SectionTitle>Suggested changes to entities</SectionTitle>
			{proposals.data.proposals.length === 0 ? (
				<Text tone="secondary">Nothing is waiting for review.</Text>
			) : (
				<ul className="m-0 grid list-none gap-4 p-0">
					{proposals.data.proposals.map((proposal) => (
						<ProposalCard
							key={proposal.decision.id}
							proposal={proposal}
							names={names}
						/>
					))}
				</ul>
			)}
		</section>
	);
}
