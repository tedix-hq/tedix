import type { DbClient } from "@tedix/db/client";
import type { WalletTurnCreditsResult } from "@tedix/api-contract/schemas/billing-wallet";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import {
	catalogForRunnerPolicy,
	getPublishedModelCatalog,
} from "@tedix/db/queries/model-catalog";
import { findCatalogEntry } from "@tedix/api-contract/schemas/model-catalog";
import {
	creditLimitDetail,
	creditLimitMessage,
	type CheckTurnCreditsInput,
	type CheckTurnCreditsResponse,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { tedixCreditsOff } from "@tedix/api-contract/utils/runner-provider-order";
import { resolveBillingSettlementMode } from "../lib/billing-settlement-mode";
import { walletRpc } from "../lib/wallet-rpc";

/**
 * Whether a tedi turn no person started can still be paid, read before its
 * facet opens. The organization's wallet answers, as it does for each model
 * call: it refuses when the monthly credits, or this tedi's monthly cap, have
 * none left, and when the credits left do not cover the last such call it
 * refused. At that limit only a model paid for by the organization can answer.
 * The runtime skips Tedix-paid steps and inference admission still checks
 * the live credential before each call.
 */
export async function checkTurnCredits(input: {
	db: DbClient;
	env: Parameters<typeof walletRpc>[0] & {
		TEDIX_BILLING_SETTLEMENT_MODE?: string;
	};
	request: CheckTurnCreditsInput;
}): Promise<CheckTurnCreditsResponse> {
	if (resolveBillingSettlementMode(input.env) !== "managed")
		return { allowed: true };
	const { organizationId, tediId, modelRef } = input.request;
	const [policy, wallet] = await Promise.all([
		getOrganizationRunnerPolicy(input.db, organizationId),
		walletRpc(input.env).wallet(organizationId, "turn-credits", {
			organizationId,
			tediId,
		}) as Promise<WalletTurnCreditsResult>,
	]);
	if (tedixCreditsOff(policy) || wallet.allowed) return { allowed: true };
	const { code } = wallet;
	if (
		code !== "monthly_credit_limit_reached" &&
		code !== "tedi_monthly_credit_cap_reached"
	)
		return { allowed: true };
	if (modelRef) {
		const catalog = catalogForRunnerPolicy(
			await getPublishedModelCatalog(input.db),
			policy,
		);
		const model = findCatalogEntry(modelRef, catalog.entries);
		if (model?.payer === "tenant" && model.governance.routingMode === "fixed")
			return { allowed: true, ownModelOnly: true };
	}
	return {
		allowed: false,
		code,
		message:
			code === "monthly_credit_limit_reached"
				? creditLimitDetail(wallet)
				: creditLimitMessage(code, wallet),
	};
}
