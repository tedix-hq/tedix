import type { RuntimeEntitlementSummary } from "@tedix/api-contract/contracts/runtime-entitlements";
import { PLAN_ENDED_TITLE, planHasEnded } from "./plan-ended";

const PROVIDER_NOTE =
	" A connected provider does not change this; the organization's plan decides whether chat can use AI.";

/**
 * Why chat cannot send because the organization's plan does not admit AI,
 * read from the same summary the admission path uses. Null while the plan is
 * unknown or admits inference, so the server still decides in those cases.
 */
export function chatPlanBlockReason(
	data: { entitlement: RuntimeEntitlementSummary | null } | undefined,
): string | null {
	if (!data) return null;
	const plan = data.entitlement;
	if (!plan) {
		return `This organization has no plan, so chat can't use AI. An organization owner can set one up in Billing.${PROVIDER_NOTE}`;
	}
	if (plan.active) return null;
	if (plan.status === "past_due") {
		return `Your ${plan.planName} plan's payment needs attention, so chat can't use AI. An organization owner can review Billing.${PROVIDER_NOTE}`;
	}
	if (planHasEnded(plan)) return PLAN_ENDED_TITLE;
	if (plan.status === "suspended") {
		return `Your ${plan.planName} plan is ${plan.status}, so chat can't use AI. An organization owner can review Billing.${PROVIDER_NOTE}`;
	}
	return `Your ${plan.planName} plan's billing period has ended, so chat can't use AI. An organization owner can renew it in Billing.${PROVIDER_NOTE}`;
}
