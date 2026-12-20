/**
 * Shared types and unit pricing for voice billing: the refusal, the billed
 * subject, and governed-rate prices for Tedix-paid and own-key speech units.
 */

import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { type DbClient } from "@tedix/db/client";
import type { RuntimeEntitlementDenialCode } from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	resolveDirectProviderUsagePrice,
	resolveVendorModelUsagePrice,
} from "@tedix/db/queries/billing/provider-usage-prices";
import type { BillingUsageSource } from "@tedix/db/schema/billing-usage";
import {
	type VoiceProvider,
	type VoiceRoute,
	type VoiceRouteRequest,
	VoiceBillingRefusal,
} from "@tedix/voice/billing";
import type { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import { BILLING_POLICY_DENIED_MESSAGE } from "../rpc/routers/kernel/billing-reservation";

export interface VoiceBillingEnv extends CoreStoreEnv {
	TEDIX_BILLING_SETTLEMENT_MODE?: string;
	TEDIX_STRIPE_MODE?: string;
	SECRETS_MASTER_KEY?: string;
	D1_REQUESTS?: Parameters<typeof emitCallCostDataPoints>[0];
}

/** One priced voice attempt on Tedix's account. */
export interface VoiceCreditAttempt {
	provider: VoiceProvider;
	model: string;
	deploymentScope: string;
	usageKind: VoiceRouteRequest["usageKind"];
	unit: VoiceRouteRequest["unit"];
	estimatedQuantity: number;
}

/** Admission refused the speech call; the message is the canonical denial. */
export class VoiceCreditRefusal extends VoiceBillingRefusal {
	constructor(
		override readonly code: RuntimeEntitlementDenialCode,
		message = `${BILLING_POLICY_DENIED_MESSAGE}${code}`,
	) {
		super(code, message);
		this.name = "VoiceCreditRefusal";
	}
}

export function priceUnits(
	db: DbClient,
	attempt: Pick<VoiceCreditAttempt, "provider" | "model" | "deploymentScope">,
	quantity: number,
	occurredAt: string,
) {
	return resolveDirectProviderUsagePrice(
		db,
		{
			provider: attempt.provider,
			modelId: attempt.model,
			deploymentScope: attempt.deploymentScope,
			occurredAt,
		},
		{
			inputTokens: quantity,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		},
	);
}

/** Price units on an organization's own key, independent of Tedix's deployments. */
export function priceOwnKeyUnits(
	db: DbClient,
	route: Pick<VoiceRoute, "provider" | "model">,
	quantity: number,
	occurredAt: string,
) {
	return resolveVendorModelUsagePrice(
		db,
		{ provider: route.provider, modelId: route.model, occurredAt },
		{
			inputTokens: quantity,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		},
	);
}

export function assertQuantity(value: number, label: string): void {
	if (!Number.isSafeInteger(value) || value < 1 || value > 10_000_000)
		throw new Error(`Invalid voice ${label}: ${value}`);
}

export interface VoiceBillingSubject {
	organizationId: string;
	tediId?: string | null;
	userId?: string;
	source: BillingUsageSource;
}
