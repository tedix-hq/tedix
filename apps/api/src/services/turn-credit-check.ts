import type { DbClient } from "@tedix/db/client";
import {
	creditRefusalReason,
	getCreditPoolSnapshot,
} from "@tedix/db/queries/billing/credit-pool";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import {
	creditRenewalSentence,
	type CheckTurnCreditsInput,
	type CheckTurnCreditsResponse,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { tedixCreditsOff } from "@tedix/api-contract/utils/runner-provider-order";
import { resolveBillingSettlementMode } from "../lib/billing-settlement-mode";

/**
 * Whether a tedi turn no person started can still be paid, read before its
 * facet opens. It refuses when the organization's monthly credits, or this
 * tedi's monthly cap, have none left. An own key or gateway does not exempt
 * the turn: it can pay only some model calls, while the turn's skill ranking,
 * tool and code runs, and any model without a usable key still draw on Tedix
 * credits. Credits switched off or unmanaged settlement go on to admission.
 */
export async function checkTurnCredits(input: {
	db: DbClient;
	env: { TEDIX_BILLING_SETTLEMENT_MODE?: string };
	request: CheckTurnCreditsInput;
	nowMs?: number;
}): Promise<CheckTurnCreditsResponse> {
	if (resolveBillingSettlementMode(input.env) !== "managed")
		return { allowed: true };
	const { organizationId, tediId } = input.request;
	const now = new Date(input.nowMs ?? Date.now()).toISOString();
	const [policy, snapshot] = await Promise.all([
		getOrganizationRunnerPolicy(input.db, organizationId),
		getCreditPoolSnapshot(input.db, {
			organizationId,
			now,
			subject: { tediId },
		}),
	]);
	if (tedixCreditsOff(policy) || !snapshot) return { allowed: true };
	const code = creditRefusalReason(snapshot, { now, credits: 1 });
	if (
		code !== "monthly_credit_limit_reached" &&
		code !== "tedi_monthly_credit_cap_reached"
	)
		return { allowed: true };
	return {
		allowed: false,
		code,
		message: creditRenewalSentence(snapshot.periodEnd),
	};
}
