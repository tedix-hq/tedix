import type { RuntimeEntitlementDenialCode } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { FacetBudgetName, FacetBudgetStopReason } from "./facet-turn-stop";
import type { TurnTriggerKind } from "./turn-trigger";

/** What started the turn and a hashed tedi reference (`tediLogRef`). */
export interface FacetBudgetStopOrigin {
	trigger: TurnTriggerKind;
	tediRef: string;
}

export function logTediFacetBudgetStop(
	surface: "conversation" | "sse",
	reason: FacetBudgetStopReason | "billing_policy_denied",
	budgetName: FacetBudgetName | RuntimeEntitlementDenialCode,
	origin: FacetBudgetStopOrigin,
): void {
	const expectedStop =
		reason === "billing_policy_denied" || reason === "step_ceiling";
	console[expectedStop ? "warn" : "error"]({
		component: "tedi-runtime",
		event: "tedi.facet.budget_stopped",
		surface,
		reason,
		budgetName,
		trigger: origin.trigger,
		tediRef: origin.tediRef,
	});
}

/** Billing denials that stop a turn on a credit or spend budget. */
export function isBillingBudgetStop(
	code: RuntimeEntitlementDenialCode,
): boolean {
	switch (code) {
		case "monthly_credit_limit_reached":
		case "credits_set_aside":
		case "tedi_monthly_credit_cap_reached":
		case "member_monthly_credit_cap_reached":
		case "work_budget_exhausted":
		case "provider_spend_limit_reached":
			return true;
		default:
			return false;
	}
}

export function logTediFacetBillingBudgetStop(
	surface: "conversation" | "sse",
	code: RuntimeEntitlementDenialCode,
	origin: FacetBudgetStopOrigin,
): void {
	if (isBillingBudgetStop(code))
		logTediFacetBudgetStop(surface, "billing_policy_denied", code, origin);
}

/**
 * A turn no person started was refused on a budget after this tedi already
 * logged its hourly `tedi.facet.budget_stopped` line.
 */
export function logTediFacetBudgetPaused(
	origin: FacetBudgetStopOrigin,
	budgetName: RuntimeEntitlementDenialCode,
	resumesAt: string | null,
): void {
	console.warn({
		component: "tedi-runtime",
		event: "tedi.facet.budget_paused",
		budgetName,
		trigger: origin.trigger,
		tediRef: origin.tediRef,
		resumesAt,
	});
}
