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
		blockers.push(
			"Assign a role track before considering career-stage movement.",
		);
	}
	if (profile.validatedExperience.creditedOpportunities === 0) {
		blockers.push(
			"No independently verified, non-trivial held-out work has earned experience yet.",
		);
	}
	if (profile.validatedExperience.standing === "contested") {
		blockers.push(
			"Resolve the negative records through independently verified remediation.",
		);
	}
	if (profile.validatedExperience.standing === "blocked") {
		blockers.push(
			"A policy violation blocks promotion until an owner resolves and recertifies it.",
		);
	}
	if (profile.validatedExperience.truncated) {
		blockers.push(
			"Only part of the record is shown; review all of it before promotion.",
		);
	}
	if (
		profile.entrustments.every((entry) => entry.effectiveStatus !== "active")
	) {
		blockers.push(
			"No active task-specific entrustment demonstrates earned operating scope.",
		);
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
	observe: "Observe",
	recommend: "Recommend",
	execute_preapproved: "Execute pre-approved",
	execute_reviewed: "Execute with review",
	autonomous: "Autonomous",
	delegate: "May delegate",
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
