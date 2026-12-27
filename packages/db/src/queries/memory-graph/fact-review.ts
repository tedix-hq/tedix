import type { MemoryReviewState } from "@tedix/agent-governance/types";
import type { MemoryFact } from "../../schema/memory-facts";

export class OrganizationMemoryRevisionError extends Error {
	constructor(
		readonly code: "NOT_FOUND" | "CONFLICT",
		message: string,
	) {
		super(message);
	}
}

/** Evidence-only facts are accepted as evidence, not as instructions. */
export function factReviewState(
	status: MemoryFact["reviewStatus"],
): MemoryReviewState {
	switch (status) {
		case "confirmed":
		case "evidence_only":
			return "approved";
		case "rejected":
		case "restricted":
		case "stale":
		case "disputed":
		case "superseded":
			return "rejected";
		default:
			return "pending";
	}
}

export type FactReviewUpdates = Partial<
	Pick<
		MemoryFact,
		| "reviewStatus"
		| "usePolicy"
		| "priority"
		| "visibility"
		| "topicKey"
		| "archivedAt"
		| "status"
		| "lastVerifiedAt"
		| "metadata"
	>
>;

export type FactMutationUpdates = FactReviewUpdates &
	Partial<
		Pick<
			MemoryFact,
			| "content"
			| "summary"
			| "validTo"
			| "promotedFrom"
			| "promotedAt"
			| "updatedAt"
		>
	>;
