import { ORPCError } from "@orpc/server";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";

/** Generic project edits cannot install, replace or remove standing observer authority. */
export function projectMetadataForUpdate(
	existing: Record<string, JsonValue> | null,
	incoming: Record<string, JsonValue> | undefined,
) {
	if (incoming === undefined) return undefined;
	if (
		Object.hasOwn(incoming, "repositoryObserver") &&
		stableStringify(incoming.repositoryObserver) !==
			stableStringify(existing?.repositoryObserver)
	)
		throw new ORPCError("FORBIDDEN", {
			message: "Use configure_repository_observer to change observer authority",
		});
	return {
		...incoming,
		...(incoming.workProposalTriage === undefined &&
		existing?.workProposalTriage !== undefined
			? { workProposalTriage: existing.workProposalTriage }
			: {}),
		...(incoming.workOperators === undefined &&
		existing?.workOperators !== undefined
			? { workOperators: existing.workOperators }
			: {}),
		...(incoming.reviewRule === undefined && existing?.reviewRule !== undefined
			? { reviewRule: existing.reviewRule }
			: {}),
		...(incoming.workTriage === undefined && existing?.workTriage !== undefined
			? { workTriage: existing.workTriage }
			: {}),
		...(incoming.workSpecificationContributors === undefined &&
		existing?.workSpecificationContributors !== undefined
			? {
					workSpecificationContributors: existing.workSpecificationContributors,
				}
			: {}),
		...(existing?.repositoryObserver === undefined
			? {}
			: { repositoryObserver: existing.repositoryObserver }),
	};
}
