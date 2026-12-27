import type { DelegationProfile } from "@tedix/api-contract/contracts/earned-delegation";
import type { BadgeVariant } from "@/components/kumo/badge";

export type Entrustment = DelegationProfile["entrustments"][number];

/**
 * Profile-level evidence gaps that are visible WITHOUT re-running the server's
 * readiness evaluation. This surface never declares readiness — the server
 * still owns activity, version, risk scope, evidence policy, and independent
 * verification.
 */
export function deriveObservedPromotionGaps(
	profile: DelegationProfile,
): string[] {
	const blockers: string[] = [];
	if (!profile.activeRole) {
		blockers.push("Give this tedi a role first.");
	}
	if (profile.validatedExperience.creditedOpportunities === 0) {
		blockers.push("None of its work has been checked by someone else yet.");
	}
	if (profile.validatedExperience.standing === "contested") {
		blockers.push(
			"Some of its work had problems. Fix them and have the fix checked by someone else.",
		);
	}
	if (profile.validatedExperience.standing === "blocked") {
		blockers.push(
			"It broke a rule. An owner has to settle that before it can earn more.",
		);
	}
	if (profile.validatedExperience.truncated) {
		blockers.push(
			"Only the most recent work is counted here. Look at all of it before giving more permissions.",
		);
	}
	if (
		profile.entrustments.every((entry) => entry.effectiveStatus !== "active")
	) {
		blockers.push("It has no earned permission in use right now.");
	}
	return blockers;
}

/**
 * Effective status ranked so what CURRENTLY authorizes work reads first, then
 * what was narrowed, then what lapsed. Ties break on activity name so two
 * identical profiles always render in the same order.
 */
const ENTRUSTMENT_STATUS_RANK: Record<Entrustment["effectiveStatus"], number> =
	{ active: 0, restricted: 1, expired: 2, revoked: 3 };

export function sortEntrustments(
	entrustments: readonly Entrustment[],
): Entrustment[] {
	return [...entrustments].sort(
		(a, b) =>
			ENTRUSTMENT_STATUS_RANK[a.effectiveStatus] -
				ENTRUSTMENT_STATUS_RANK[b.effectiveStatus] ||
			a.activity.name.localeCompare(b.activity.name),
	);
}

export const ENTRUSTMENT_LEVEL_LABELS: Record<Entrustment["level"], string> = {
	observe: "Observes only",
	recommend: "Makes recommendations",
	execute_preapproved: "Acts with prior approval",
	execute_reviewed: "Acts, then is reviewed",
	autonomous: "Acts independently",
	delegate: "May hand work to others",
};

export const ENTRUSTMENT_STATUS_VARIANTS: Record<
	Entrustment["effectiveStatus"],
	BadgeVariant
> = {
	active: "success",
	restricted: "warning",
	expired: "outline",
	revoked: "error",
};
