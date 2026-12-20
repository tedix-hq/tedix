import type { UseMutationResult } from "@tanstack/react-query";
import type { CardRevision } from "@tedix/api-contract/schemas/card-revisions";
import type { CardRevisionTarget } from "@/components/card-revision-panel";
import {
	cardRevisionDiff,
	cardRevisionHunks,
	keepOriginalHunks,
	proposalRevisionHunks,
	keepOriginalProposalHunks,
	proposalRevisionBody,
} from "@/lib/card-revision-diff";

// Replay the submitted payload, including its version checks, after a failure.
export function revisionAction<Data, Input, Args extends unknown[]>(
	mutation: UseMutationResult<Data, Error, Input>,
	prepare: (...args: Args) => Input,
) {
	return {
		...mutation,
		mutate: (...args: Args) => mutation.mutate(prepare(...args)),
		retry: () => {
			if (mutation.variables !== undefined) mutation.mutate(mutation.variables);
		},
	};
}

export function deriveCardRevisionState(
	pages: readonly { revisions: CardRevision[] }[] | undefined,
	compareBefore: number | undefined,
	compareAfter: number | undefined,
) {
	const revisions = (pages?.flatMap((page) => page.revisions) ?? []).sort(
		(a, b) => a.revision - b.revision,
	);
	const current = revisions.at(-1);
	const keptHunks = current?.keptHunks ?? [];
	const reviewed = keptHunks.length
		? revisions.find(
				(revision) => revision.revision === keptHunks[0]!.fromRevision,
			)
		: current;
	const previous = revisions.find(
		(revision) => revision.revision === (reviewed?.revision ?? 0) - 1,
	);
	const hunks =
		reviewed && previous
			? reviewed.proposal && previous.proposal
				? proposalRevisionHunks(previous.proposal, reviewed.proposal)
				: cardRevisionHunks(previous.body, reviewed.body)
			: [];
	const left =
		revisions.find((revision) => revision.revision === compareBefore) ??
		revisions.at(-2);
	const right =
		revisions.find((revision) => revision.revision === compareAfter) ?? current;
	const comparison =
		left && right ? cardRevisionDiff(left.body, right.body) : [];
	return {
		revisions,
		current,
		keptHunks,
		reviewed,
		previous,
		hunks,
		left,
		right,
		comparison,
	};
}

export function prepareKeepOriginal(
	target: CardRevisionTarget,
	{
		current,
		reviewed,
		previous,
		hunks,
		keptHunks,
	}: ReturnType<typeof deriveCardRevisionState>,
	index: number,
) {
	const hunk = hunks.find((hunk) => hunk.index === index)!;
	const kept = [
		...keptHunks,
		{
			fromRevision: reviewed!.revision,
			index,
			original: hunk.original,
			replacement: hunk.replacement,
		},
	];
	const keptIndexes = kept.map((hunk) => hunk.index);
	const proposal =
		reviewed!.proposal && previous?.proposal
			? keepOriginalProposalHunks(
					previous.proposal,
					reviewed!.proposal,
					keptIndexes,
				)
			: undefined;
	return {
		requestId: target.requestId,
		expectedRequestVersion: target.version,
		expectedRevision: current!.revision,
		body: proposal
			? proposalRevisionBody(proposal)
			: keepOriginalHunks(hunks, keptIndexes),
		proposal,
		keptHunks: kept,
		summary: `Kept original wording in ${kept.length} ${kept.length === 1 ? "change" : "changes"}.`,
	};
}
