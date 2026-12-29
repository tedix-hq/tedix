import type { CreditAllowance } from "@tedix/api-contract/schemas/billing-credits";
import { usagePercent } from "@/lib/billing-credits";
import { creditPeriodLabel } from "@/lib/credit-period";
import { formatCredits } from "@/lib/format";

/** "3,760 credits left of 5,000" or, without a cap, "1,240 credits used". */
export function creditAllowanceSummary(allowance: CreditAllowance): string {
	if (allowance.capCredits === null)
		return `${formatCredits(allowance.usedCredits)} used, no monthly cap`;
	return `${formatCredits(allowance.remainingCredits)} left of ${formatCredits(allowance.capCredits)}`;
}

export function creditAllowanceRenewal(allowance: CreditAllowance): string {
	return creditPeriodLabel(allowance.periodEnd, allowance.accountStatus);
}

/** Share of the cap used; null without a cap. */
export function creditAllowancePercent(
	allowance: CreditAllowance,
): number | null {
	return allowance.capCredits === null
		? null
		: usagePercent(allowance.usedCredits, allowance.capCredits);
}
