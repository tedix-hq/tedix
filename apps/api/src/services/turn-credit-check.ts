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
import {
	effectiveProviders,
	tedixCreditsOff,
} from "@tedix/api-contract/utils/runner-providers";
import { resolveBillingSettlementMode } from "../lib/billing-settlement-mode";

/**
 * Whether a tedi turn no person started can still be paid, read before its
 * facet opens. It refuses only what admission would refuse for every call of
 * the turn: Tedix credits are the organization's only payer and the
 * organization's monthly credits, or this tedi's monthly cap, have none left.
 * An own key or gateway, credits switched off, or unmanaged settlement may pay
 * the call some other way, so those turns go on to admission.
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
	const ownPayer = Object.values(effectiveProviders(policy)).some(
		(provider) =>
			provider.enabled &&
			(provider.kind === "api_key" || provider.kind === "gateway"),
	);
	if (tedixCreditsOff(policy) || ownPayer || !snapshot)
		return { allowed: true };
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
