import type { FactType } from "@tedix/db/queries/memory-graph/facts";
import { isUnapprovedRule } from "@tedix/db/schema/memory-fact-policy";
import type { MemoryFact } from "@tedix/db/schema/memory-facts";

const BLOCKED_REVIEW_STATUSES = new Set([
	"restricted",
	"rejected",
	"superseded",
	"stale",
	"disputed",
]);

export type MemorySearchFactEligibility = {
	orgId: string;
	tediId?: string;
	/** The query already checked who can open the chat a fact came from. */
	readsChats?: boolean;
	domainId?: string;
	factType?: FactType;
	minConfidence?: number;
	includeGraphAnchors?: boolean;
};

export function isMemorySearchFactEligible(
	fact: MemoryFact,
	options: MemorySearchFactEligibility,
): boolean {
	if (fact.organizationId !== options.orgId) return false;
	if (fact.archivedAt) return false;
	if (
		fact.validTo &&
		(!Number.isFinite(Date.parse(fact.validTo)) ||
			Date.parse(fact.validTo) <= Date.now())
	)
		return false;
	if (
		fact.validFrom &&
		(!Number.isFinite(Date.parse(fact.validFrom)) ||
			Date.parse(fact.validFrom) > Date.now())
	)
		return false;
	const expiresAt = fact.metadata?.expiresAt;
	if (
		typeof expiresAt === "string" &&
		(!Number.isFinite(Date.parse(expiresAt)) ||
			Date.parse(expiresAt) <= Date.now())
	)
		return false;
	if (BLOCKED_REVIEW_STATUSES.has(fact.reviewStatus ?? "")) return false;
	// A team rule or learned lesson no one approved yet, whatever its use policy.
	if (isUnapprovedRule(fact)) return false;
	if (options.domainId && fact.domainId !== options.domainId) return false;
	if (options.factType && fact.factType !== options.factType) return false;
	if (
		!options.includeGraphAnchors &&
		(fact.memoryScope === "graph" ||
			fact.usePolicy === "do_not_inject_automatically")
	) {
		return false;
	}
	if (
		options.minConfidence !== undefined &&
		fact.confidence < options.minConfidence
	) {
		return false;
	}

	// Visibility: org- and shared-visible facts are readable by any in-org
	// caller. A private fact is readable ONLY by its owning tedi — a request
	// without a tediId gets the least-privileged read (org + shared), never
	// every tedi's private facts.
	if (fact.visibility === "org" || fact.visibility === "shared") return true;
	if (!options.tediId) return false;
	return (
		(fact.visibility === "private" ||
			(fact.visibility === "workspace" && options.readsChats === true)) &&
		fact.tediId === options.tediId
	);
}
