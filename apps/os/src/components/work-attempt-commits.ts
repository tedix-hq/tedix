import {
	WorkAttemptSettlementSchema,
	workSettlementCommits,
} from "@tedix/api-contract/schemas/work-attempts";

/** The commits a settled Attempt recorded, and the GitHub repository when it named one. */
export function attemptCommits(
	attempt: { metadata?: Record<string, unknown> } | undefined,
): {
	shas: string[];
	repository: string | null;
} {
	const settlement = WorkAttemptSettlementSchema.safeParse(
		attempt?.metadata?.settlement,
	).data;
	const repository =
		settlement && "repository" in settlement ? settlement.repository : null;
	return {
		shas: workSettlementCommits(settlement),
		repository:
			repository && /^[\w.-]+\/[\w.-]+$/.test(repository) ? repository : null,
	};
}
