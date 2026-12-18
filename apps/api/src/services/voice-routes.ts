/**
 * Speech route planning and admission: order the organization's own keys and
 * Tedix's routes, admit the first that passes residency, spend and credits,
 * and audit each move to the next route.
 */

import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import { type DbClient } from "@tedix/db/client";
import type { ModelPayer } from "@tedix/api-contract/schemas/model-catalog";
import { WORKERS_AI_KEY_ORIGIN } from "@tedix/api-contract/schemas/provider-execution";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { RuntimeEntitlementDenialCode } from "@tedix/api-contract/schemas/runtime-entitlements";
import { azureKeyResource } from "@tedix/api-contract/utils/runner-providers";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	orderedProviders,
	tedixCreditsOff,
	tedixFallbackAllowed,
} from "@tedix/api-contract/utils/runner-provider-order";
import {
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import type {
	RuntimeVoiceReceipt,
	VoiceProvider,
	VoiceRoute,
	VoiceRouteRequest,
} from "@tedix/voice/billing";
import { resolveBillingSettlementMode } from "../lib/billing-settlement-mode";
import { authorizeRouteResidency, DataResidencyError } from "./data-residency";
import {
	type ProviderTransition,
	recordProviderTransitions,
} from "./provider-key-admission";
import { requireUnrestrictedModelEgress } from "./unrouted-model-egress";
import {
	assertQuantity,
	priceOwnKeyUnits,
	type VoiceBillingEnv,
	type VoiceBillingSubject,
	VoiceCreditRefusal,
} from "./voice-credit-pricing";
import { reserveVoiceUsage } from "./voice-usage";

type PlannedRoute =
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

/**
 * The routes a speech call may run on, in the order they are tried: the
 * organization's own enabled keys for a speech vendor, in Providers order
 * (keys that list the model first, keys that hide it last), then Tedix's
 * routes when Tedix may pay.
 */
export function planVoiceRoutes(
	policy: OrganizationRunnerPolicy | null | undefined,
	request: Pick<VoiceRouteRequest, "candidates" | "ownKeys">,
): PlannedRoute[] {
	const providers = effectiveProviders(policy);
	const rank = (key: RunnerProvider, model: string) =>
		key.models[model]?.hidden ? 2 : Object.hasOwn(key.models, model) ? 0 : 1;
	type OwnKeyRoute = Extract<PlannedRoute, { payer: "tenant" }>;
	const tenant: OwnKeyRoute[] =
		request.ownKeys === false
			? []
			: orderedProviders(providers, policy?.sourceOrder)
					.flatMap(([providerId, key]): OwnKeyRoute[] => {
						if (!key.enabled || key.kind !== "api_key") return [];
						const candidate = request.candidates.find(
							(entry) => entry.provider === key.apiKey?.vendor,
						);
						return candidate
							? [
									{
										payer: "tenant",
										providerId,
										provider: candidate.provider,
										model: candidate.model,
										key,
									},
								]
							: [];
					})
					// Array sort is stable, so Providers order holds within each rank.
					.sort((a, b) => rank(a.key, a.model) - rank(b.key, b.model));
	const tedixMayPay =
		!tedixCreditsOff(policy) &&
		(tenant.length === 0 || tedixFallbackAllowed(policy));
	const tedix: PlannedRoute[] = tedixMayPay
		? request.candidates.flatMap((candidate) =>
				candidate.deploymentScope === null
					? []
					: [
							{
								payer: "tedix" as const,
								providerId: `tedix/${candidate.provider}`,
								provider: candidate.provider,
								model: candidate.model,
								deploymentScope: candidate.deploymentScope,
							},
						],
			)
		: [];
	return [...tenant, ...tedix];
}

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
async function admitOwnKeyRoute(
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

/** Admit one Tedix route: residency and credits off, then the credit hold. */
async function admitTedixRoute(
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

const transition = (
	from: PlannedRoute,
	to: PlannedRoute,
	reason: ProviderTransition["reason"],
): ProviderTransition => ({
	fromProvider: from.providerId,
	toProvider: to.providerId,
	fromPayer: from.payer satisfies ModelPayer,
	toPayer: to.payer satisfies ModelPayer,
	reason,
});

/**
 * Admit the first route of a speech call, or with `request.after` the next
 * route after the one that failed. Returns null when no move after a failure
 * is admitted; throws {@link VoiceCreditRefusal} when no first route is.
 */
export async function admitVoiceRoute(
	env: VoiceBillingEnv,
	subject: VoiceBillingSubject,
	request: VoiceRouteRequest,
	nowMs: number = Date.now(),
): Promise<{ route: VoiceRoute; receipt: RuntimeVoiceReceipt } | null> {
	const db = coreDb(env);
	const policy =
		(await getOrganizationRunnerPolicy(db, subject.organizationId)) ?? null;
	const routes = planVoiceRoutes(policy, request);
	const failed = request.after
		? routes.findIndex(
				(route) => route.providerId === request.after!.providerId,
			)
		: -1;
	if (request.after && failed === -1) return null;
	const transitions: Array<{ from: PlannedRoute; step: ProviderTransition }> =
		[];
	const record = () =>
		Promise.all(
			transitions.map(({ from, step }) =>
				recordProviderTransitions(db, {
					organizationId: subject.organizationId,
					// Each route moves the call on at most once.
					idempotencyKey: `voice:${request.callId}:${routes.indexOf(from)}`,
					model: from.model,
					transitions: [step],
				}),
			),
		);
	const failedRoute = routes[failed];
	const firstNext = routes[failed + 1];
	if (failedRoute && firstNext)
		transitions.push({
			from: failedRoute,
			step: transition(failedRoute, firstNext, "provider_failed"),
		});
	let refusal: RuntimeEntitlementDenialCode | null = null;
	try {
		for (let index = failed + 1; index < routes.length; index++) {
			const planned = routes[index]!;
			const admitted =
				planned.payer === "tenant"
					? await admitOwnKeyRoute(
							env,
							db,
							subject.organizationId,
							policy,
							request,
							planned,
							nowMs,
						)
					: await admitTedixRoute(env, subject, request, planned, nowMs);
			if (admitted.kind === "route")
				return {
					route: admitted.route,
					receipt: {
						callId: request.callId,
						reservationId: admitted.reservationId,
						providerId: planned.providerId,
						provider: planned.provider,
						model: planned.model,
						payer: planned.payer,
						deploymentScope:
							planned.payer === "tedix" ? planned.deploymentScope : null,
						providerResource: admitted.providerResource ?? null,
					},
				};
			refusal ??= admitted.code;
			const next = routes[index + 1];
			if (next)
				transitions.push({
					from: planned,
					step: transition(planned, next, admitted.code),
				});
		}
	} finally {
		await record();
	}
	if (request.after) return null;
	if (refusal) throw new VoiceCreditRefusal(refusal);
	throw tedixCreditsOff(policy)
		? new VoiceCreditRefusal("tedix_credits_off")
		: new VoiceCreditRefusal(
				"model_route_unavailable",
				"No speech provider is available for this organization. An organization owner can add an Azure OpenAI or Workers AI key on Settings > Providers.",
			);
}
