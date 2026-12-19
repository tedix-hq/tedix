import {
	jaccardSimilarity,
	normalizeWorkItemTitle,
	tokenSet,
} from "@tedix/db/queries/work-title-similarity";
import type { WorkItem } from "@tedix/db/schema/work-items";

type ComparableProposal = Pick<WorkItem, "title" | "description" | "workKind">;

function similarity(a: string, b: string) {
	const left = normalizeWorkItemTitle(a);
	const right = normalizeWorkItemTitle(b);
	return left && right ? jaccardSimilarity(tokenSet(left), tokenSet(right)) : 0;
}

export function findProposalDuplicates(
	item: ComparableProposal,
	comparisons: (ComparableProposal & Pick<WorkItem, "id">)[],
	threshold: number,
) {
	return comparisons
		.filter((candidate) => candidate.workKind === item.workKind)
		.map((candidate) => ({
			candidate,
			score: Math.min(
				similarity(item.title, candidate.title),
				similarity(item.description ?? "", candidate.description ?? ""),
			),
		}))
		.filter(({ score }) => score >= threshold);
}
