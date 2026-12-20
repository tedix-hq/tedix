import { WORKERS_AI_KEY_ORIGIN } from "@tedix/api-contract/schemas/provider-execution";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { RuntimeEntitlementDenialCode } from "@tedix/api-contract/schemas/runtime-entitlements";
import { azureKeyResource } from "@tedix/api-contract/utils/runner-providers";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import type { DbClient } from "@tedix/db/client";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import type {
	VoiceProvider,
	VoiceRoute,
	VoiceRouteRequest,
} from "@tedix/voice/billing";
import { resolveBillingSettlementMode } from "../lib/billing-settlement-mode";
import { authorizeRouteResidency, DataResidencyError } from "./data-residency";
import { requireUnrestrictedModelEgress } from "./unrouted-model-egress";
import {
	assertQuantity,
	priceOwnKeyUnits,
	type VoiceBillingEnv,
	type VoiceBillingSubject,
	VoiceCreditRefusal,
} from "./voice-credit-pricing";
import { reserveVoiceUsage } from "./voice-usage";

export type PlannedRoute =
	| {
			payer: "tenant";
			providerId: string;
			provider: VoiceProvider;
			model: string;
			key: RunnerProvider;
	  }
	| {
			payer: "tedix";
			providerId: string;
			provider: VoiceProvider;
			model: string;
			deploymentScope: string;
	  };

type RouteAdmission =
	| {
			kind: "route";
			route: VoiceRoute;
			reservationId: string | null;
			providerResource?: string;
	  }
	| { kind: "next"; code: RuntimeEntitlementDenialCode };

function residencyRefusal(error: unknown): never {
	if (error instanceof DataResidencyError)
		throw new VoiceCreditRefusal(
			error.code.toLowerCase() as RuntimeEntitlementDenialCode,
			error.message.slice(error.code.length + 2),
		);
	throw error;
}

/**
 * Admit one own key: residency on its endpoint, its spend limit, its secret.
 * A key with a spend limit is admitted only for a model it can be priced on,
 * so every call it answers counts toward that limit.
 */
export async function admitOwnKeyRoute(
	env: VoiceBillingEnv,
	db: DbClient,
	organizationId: string,
	policy: OrganizationRunnerPolicy | null,
	request: VoiceRouteRequest,
	route: Extract<PlannedRoute, { payer: "tenant" }>,
	now: number,
): Promise<RouteAdmission> {
	const key = route.key.apiKey!;
	const resource =
		route.provider === "azure-openai"
			? azureKeyResource(key.endpoint)
			: key.accountId?.trim();
	if (!resource || !env.SECRETS_MASTER_KEY)
		return { kind: "next", code: "provider_key_unavailable" };
	await authorizeRouteResidency({
		db,
		organizationId,
		execution: {
			provider: route.provider,
			requestModel: route.model,
			providerOrigin:
				route.provider === "azure-openai"
					? `https://${resource}.openai.azure.com`
					: WORKERS_AI_KEY_ORIGIN,
			providerResource: resource,
			deployment: route.provider === "azure-openai" ? route.model : null,
			gatewayAccountId: null,
			gatewayId: null,
		},
		now,
		// The EU catalog verifies text and images; audio has no verified route.
		modalities: ["unknown"],
	}).catch(residencyRefusal);
	const limit = route.key.monthlySpendLimitUsd;
	if (limit !== undefined) {
		assertQuantity(request.estimatedQuantity, "estimate");
		const quote = await priceOwnKeyUnits(
			db,
			route,
			request.estimatedQuantity,
			new Date(now).toISOString(),
		);
		if (quote.costUsd === null)
			return { kind: "next", code: "pricing_unavailable" };
		const since = providerKeySpendMonthStart(new Date(now));
		const spent = await sumProviderKeySpend(db, {
			organizationId,
			...providerKeySpendAttribution(
				effectiveProviders(policy),
				route.providerId,
				key,
			),
			since,
		});
		if (spent.costUsd >= limit)
			return { kind: "next", code: "provider_spend_limit_reached" };
	}
	const secret = await getOrgSecret(db, organizationId, key.secretRef);
	const apiKey = secret
		? (
				await decryptSecret(
					env.SECRETS_MASTER_KEY,
					organizationId,
					secret.encryptedValue,
				)
			).trim()
		: "";
	if (apiKey.length < 8 || /[\r\n]/.test(apiKey))
		return { kind: "next", code: "provider_key_unavailable" };
	return {
		kind: "route",
		reservationId: null,
		providerResource: resource,
		route: {
			providerId: route.providerId,
			provider: route.provider,
			model: route.model,
			payer: "tenant",
			tenant: { resource, apiKey },
		},
	};
}

/** Admit one Tedix route: check residency, then hold credits in managed mode. */
export async function admitTedixRoute(
	env: VoiceBillingEnv,
	subject: VoiceBillingSubject,
	request: VoiceRouteRequest,
	route: Extract<PlannedRoute, { payer: "tedix" }>,
	now: number,
): Promise<RouteAdmission> {
	await requireUnrestrictedModelEgress(
		coreQueryDb(env),
		subject.organizationId,
		"Speech",
	).catch(residencyRefusal);
	let reservationId: string | null = null;
	if (resolveBillingSettlementMode(env) === "managed") {
		try {
			reservationId = await reserveVoiceUsage(
				env,
				subject,
				{
					provider: route.provider,
					model: route.model,
					deploymentScope: route.deploymentScope,
					usageKind: request.usageKind,
					unit: request.unit,
					estimatedQuantity: request.estimatedQuantity,
				},
				new Date(now).toISOString(),
				route,
			);
		} catch (error) {
			// Only a missing rate is specific to this route.
			if (
				error instanceof VoiceCreditRefusal &&
				error.code === "pricing_unavailable"
			)
				return { kind: "next", code: error.code };
			throw error;
		}
	}
	return {
		kind: "route",
		reservationId,
		route: {
			providerId: route.providerId,
			provider: route.provider,
			model: route.model,
			payer: "tedix",
		},
	};
}
