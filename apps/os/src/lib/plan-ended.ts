import type { RuntimeEntitlementSummary } from "@tedix/api-contract/contracts/runtime-entitlements";

export const PLAN_ENDED_TITLE = "Your plan has ended";

export function planHasEnded(
	plan: RuntimeEntitlementSummary | null | undefined,
) {
	return plan?.status === "cancelled" && !plan.active;
}
