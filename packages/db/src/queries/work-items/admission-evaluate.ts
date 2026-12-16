import type { DbQueryClient } from "../../query-client";
import {
	evaluateWorkAdmissionApprovals,
	evaluateWorkAdmissionEligibility,
} from "./admission-approval-policy";
import { hasActivePurposeContext } from "./purpose";
import {
	type Eligibility,
	type PreviewWorkAdmissionParams,
} from "./admissions";
import {
	checkAuthority,
	checkBudgets,
	checkEnvelopes,
	checkLanePolicy,
	checkRequirements,
} from "./admission-checks-authority";
import {
	checkSpecification,
	checkWaits,
	resolveDelegation,
} from "./admission-checks-spec";
import { loadAdmissionSubject } from "./admission-subject";

export async function evaluateAdmissionEligibility(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
): Promise<Eligibility> {
	const { item, approvalPolicy, session, retry } = await loadAdmissionSubject(
		db,
		p,
	);
	const specification = await checkSpecification(db, p, item, session);
	if (specification) return specification;
	const wait = checkWaits(item, retry);
	if (wait) return wait;
	const delegation = await resolveDelegation(db, p, item);
	if (delegation.refusal) return delegation.refusal;
	const { ancestors, inheritedAuthority } = delegation;
	const authority = checkAuthority(p, item, approvalPolicy, inheritedAuthority);
	if (authority.refusal) return authority.refusal;
	const { independentApprovals } = authority;
	const resources = checkRequirements(item);
	if (resources.refusal) return resources.refusal;
	const { requirements } = resources;
	const budgets = await checkEnvelopes(db, p, item, ancestors);
	if (budgets.refusal) return budgets.refusal;
	const { envelopes } = budgets;
	const lanePolicy = checkLanePolicy(
		p,
		item,
		delegation,
		requirements,
		envelopes,
	);
	if (lanePolicy) return lanePolicy;
	const budget = await checkBudgets(db, item, requirements, envelopes);
	if (budget) return budget;
	const ownerDelegated = Boolean(item.ownerDelegated);
	const eligibility = evaluateWorkAdmissionEligibility(item, {
		purposeActive: hasActivePurposeContext(item, p.now, ownerDelegated),
		activeAttemptId: null,
		blockingDependencyId: null,
		missingCapability: null,
		approval: evaluateWorkAdmissionApprovals(
			item,
			independentApprovals,
			inheritedAuthority || ownerDelegated,
			approvalPolicy,
		),
		blockedResourceKey: null,
		budgetBlocked: false,
	});
	if (!eligibility.eligible)
		return {
			item,
			requirements,
			envelopes,
			rejection: {
				code: eligibility.blocker ?? "evaluation_required",
				reason:
					eligibility.detail ?? "Admission eligibility was not established",
			},
		};
	return { item, requirements, envelopes, approvalPolicy };
}
