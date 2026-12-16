/**
 * Providers admission and credits for speech-to-text and text-to-speech.
 *
 * Each speech attempt runs on one route the organization's Providers admit:
 *
 * - its own Azure OpenAI or Workers AI key (Settings > Providers), tried in
 *   Providers order. The key pays: no credits move, the call counts against
 *   the key's monthly spend limit, and an answered call writes a tenant-paid
 *   ledger row (gateway id `provider-voice`) that shows in the key's usage.
 * - Tedix's own account, billed to Tedix credits: Azure, then Workers AI.
 *   Tedix routes are offered only while Tedix credits are on, and after an
 *   own key only when the organization allows fallback to Tedix included.
 *
 * Data residency is checked on the final route before anything is sent. No
 * EU provider catalog entry covers audio, so an organization that requires
 * EU processing gets no speech route. A route that cannot be admitted, or
 * that fails when called, moves the call to the next admitted route; each
 * move is written to the audit log as `provider.transition` with the
 * provider and payer before and after.
 *
 * Voice is priced by its own unit: audio seconds for transcription, input
 * characters for speech. Its governed rate is a `provider_model_rate_versions`
 * row whose input price is USD micros per million units and whose output and
 * cache prices are zero, so the shared reserve and settle path prices units
 * exactly as it prices tokens. A Tedix route with no governed rate is not
 * admitted (`pricing_unavailable`); voice settles from the rate, never from
 * AI Gateway's reported cost. An own-key call is priced from the governed
 * rate of the same vendor model on any deployment, so its spend does not
 * depend on Tedix having a deployment of the model; a key with a monthly
 * spend limit is not admitted for a model that has no such rate.
 */

import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { type DbClient } from "@tedix/db/client";
import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import type { ModelPayer } from "@tedix/api-contract/schemas/model-catalog";
import { WORKERS_AI_KEY_ORIGIN } from "@tedix/api-contract/schemas/provider-execution";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { RuntimeEntitlementDenialCode } from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	azureKeyResource,
	effectiveProviders,
	orderedProviders,
	tedixCreditsOff,
	tedixFallbackAllowed,
} from "@tedix/api-contract/utils/runner-providers";
import {
	resolveDirectProviderUsagePrice,
	resolveVendorModelUsagePrice,
} from "@tedix/db/queries/billing/provider-model-rates";
import {
	PROVIDER_VOICE_GATEWAY_ID,
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import {
	getVoiceBillingReservation,
	releaseBillingReservation,
	reserveBillingUsage,
} from "@tedix/db/queries/billing/reservations";
import { settleBillingUsage } from "@tedix/db/queries/billing/settlement";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import type { BillingUsageSource } from "@tedix/db/schema/billing-usage";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import {
	type RuntimeVoiceCompletion,
	type RuntimeVoiceReceipt,
	type VoiceBilling,
	type VoiceProvider,
	type VoiceRoute,
	type VoiceRouteRequest,
	type VoiceUsageMeasurement,
	VoiceBillingRefusal,
} from "@tedix/voice/billing";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import { resolveBillingSettlementMode } from "../lib/billing-settlement-mode";
import { resolveStripeEnvironment } from "../lib/stripe-environment";
import { BILLING_POLICY_DENIED_MESSAGE } from "../rpc/routers/kernel/billing-reservation";
import { authorizeRouteResidency, DataResidencyError } from "./data-residency";
import {
	type ProviderTransition,
	recordProviderTransitions,
} from "./provider-key-admission";
import { requireUnrestrictedModelEgress } from "./unrouted-model-egress";

/** Same hold lifetime as kernel and runtime inference reservations. */
const VOICE_HOLD_MS = 10 * 60 * 1_000;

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

function priceUnits(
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
function priceOwnKeyUnits(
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

function assertQuantity(value: number, label: string): void {
	if (!Number.isSafeInteger(value) || value < 1 || value > 10_000_000)
		throw new Error(`Invalid voice ${label}: ${value}`);
}

export interface VoiceBillingSubject {
	organizationId: string;
	tediId?: string | null;
	userId?: string;
	source: BillingUsageSource;
}

/** Reserve credits for one Tedix-paid attempt and keep what prices it. */
export async function reserveVoiceUsage(
	env: VoiceBillingEnv,
	subject: VoiceBillingSubject,
	attempt: VoiceCreditAttempt,
	admittedAt: string,
	route?: Pick<VoiceRoute, "providerId">,
) {
	if (resolveBillingSettlementMode(env) !== "managed")
		throw new Error("Voice credit admission requires managed settlement");
	assertQuantity(attempt.estimatedQuantity, "estimate");
	const quote = await priceUnits(
		coreDb(env),
		attempt,
		attempt.estimatedQuantity,
		admittedAt,
	);
	if (quote.costUsd === null || !quote.rateVersionId)
		throw new VoiceCreditRefusal("pricing_unavailable");

	const reservationId = crypto.randomUUID();
	const decision = await reserveBillingUsage(coreDb(env), {
		organizationId: subject.organizationId,
		tediId: subject.tediId ?? null,
		userId: subject.userId,
		source: subject.source,
		id: reservationId,
		provider: attempt.provider,
		model: attempt.model,
		deploymentScope: attempt.deploymentScope,
		estimatedInputTokens: attempt.estimatedQuantity,
		estimatedOutputTokens: 0,
		idempotencyKey: `voice:${reservationId}`,
		expiresAt: new Date(Date.parse(admittedAt) + VOICE_HOLD_MS).toISOString(),
		metadata: {
			...attempt,
			rateVersionId: quote.rateVersionId,
			payer: "tedix",
			providerId: route?.providerId ?? `tedix/${attempt.provider}`,
		},
		now: admittedAt,
	});
	if (!decision.allowed) throw new VoiceCreditRefusal(decision.code);
	return reservationId;
}

async function settleVoiceUsage(
	env: VoiceBillingEnv,
	db: DbClient,
	subject: { organizationId: string; tediId?: string | null; source: string },
	reservationId: string,
	attempt: VoiceCreditAttempt,
	admittedAt: string,
	usage: VoiceUsageMeasurement,
	now: string,
) {
	assertQuantity(usage.quantity, "usage");
	const priced = await priceUnits(db, attempt, usage.quantity, admittedAt);
	if (priced.costUsd === null)
		throw new Error(
			`Voice rate no longer resolves for ${attempt.provider}/${attempt.model}: ${priced.reason}`,
		);
	await settleBillingUsage(db, {
		stripeEnvironment: resolveStripeEnvironment(env),
		id: crypto.randomUUID(),
		organizationId: subject.organizationId,
		tediId: subject.tediId ?? null,
		reservationId,
		providerUsageId: `voice:${reservationId}`,
		provider: attempt.provider,
		model: attempt.model,
		source: subject.source as BillingUsageSource,
		inputTokens: 0,
		outputTokens: 0,
		providerCostMicros: Math.round(priced.costUsd * 1_000_000),
		usageQuality: usage.measured ? "provider_reported" : "estimated",
		providerCostQuality: "estimated",
		meteringReady: true,
		rateCardVersion: priced.rateVersionId,
		occurredAt: now,
		metadata: {
			usageKind: attempt.usageKind,
			unit: attempt.unit,
			quantity: usage.quantity,
			measured: usage.measured,
			deploymentScope: attempt.deploymentScope,
			payer: "tedix",
		},
		now,
	});
}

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

/**
 * Write the tenant-paid ledger row of an answered own-key speech call from
 * its receipt: the key may since have been changed or removed, and the row
 * must still name the key and resource that paid.
 */
async function recordOwnKeyVoiceCall(
	env: VoiceBillingEnv,
	db: DbClient,
	input: {
		organizationId: string;
		tediId?: string | null;
		receipt: RuntimeVoiceReceipt;
		usage: VoiceUsageMeasurement;
	},
	now: string,
) {
	const { receipt } = input;
	assertQuantity(input.usage.quantity, "usage");
	const resource = receipt.providerResource;
	if (!resource) throw new Error("Voice receipt names no provider resource");
	const priced = await priceOwnKeyUnits(
		db,
		receipt,
		input.usage.quantity,
		now,
	).catch(() => null);
	const costUsd = priced?.costUsd ?? null;
	const inserted = await insertCallCosts(db, [
		{
			id: crypto.randomUUID(),
			orgId: input.organizationId,
			tediId: input.tediId ?? null,
			gatewayLogId: `${PROVIDER_VOICE_GATEWAY_ID}:${receipt.callId}:${receipt.providerId}`,
			gatewayId: PROVIDER_VOICE_GATEWAY_ID,
			snapshotAt: now,
			model: receipt.model,
			provider: receipt.provider,
			providerResource: resource,
			providerBaseUrl:
				receipt.provider === "azure-openai"
					? `https://${resource}.openai.azure.com`
					: WORKERS_AI_KEY_ORIGIN,
			deployment: receipt.provider === "azure-openai" ? receipt.model : null,
			runId: null,
			workItemId: null,
			sessionType: input.tediId ? "tedi" : "kernel",
			source: `${receipt.providerId}:voice`,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 0,
			estimatedCostUsd: costUsd,
			// No execution: the organization's key paid, so no Tedix credits move.
			executionId: null,
			rateVersionId: costUsd === null ? null : (priced?.rateVersionId ?? null),
			costBasis: costUsd === null ? "unknown" : "governed_estimate",
			costReason: costUsd === null ? "missing_rate" : "tenant_paid",
			sessionCount: 1,
			success: true,
			cached: false,
			dataQuality: costUsd === null ? "quarantined_no_pricing" : "ok",
		},
	]);
	emitCallCostDataPoints(env.D1_REQUESTS, inserted.map(callCostAnalyticsEvent));
}

/** Settle or release one admitted attempt from its receipt. */
export async function finishVoiceUsage(
	env: VoiceBillingEnv,
	input: RuntimeVoiceCompletion,
	nowMs: number = Date.now(),
): Promise<void> {
	const db = coreDb(env);
	const now = new Date(nowMs).toISOString();
	const { receipt } = input;
	if (receipt.payer === "tenant") {
		if ("usage" in input)
			await recordOwnKeyVoiceCall(
				env,
				db,
				{ ...input, usage: input.usage },
				now,
			);
		return;
	}
	if (!receipt.reservationId) return;
	const reservation = await getVoiceBillingReservation(db, {
		organizationId: input.organizationId,
		reservationId: receipt.reservationId,
	});
	if (!reservation) throw new Error("Voice reservation not found");
	if ("reason" in input) {
		await releaseBillingReservation(db, {
			organizationId: input.organizationId,
			reservationId: receipt.reservationId,
			reason: input.reason,
			now,
		});
		return;
	}
	const {
		provider,
		model,
		deploymentScope,
		usageKind,
		unit,
		estimatedQuantity,
	} = reservation.metadata;
	if (
		(provider !== "azure-openai" && provider !== "workers-ai") ||
		typeof model !== "string" ||
		typeof deploymentScope !== "string" ||
		typeof estimatedQuantity !== "number" ||
		!(
			(usageKind === "voice_stt" && unit === "seconds") ||
			(usageKind === "voice_tts" && unit === "characters")
		)
	)
		throw new Error("Invalid voice reservation metadata");
	await settleVoiceUsage(
		env,
		db,
		reservation,
		reservation.id,
		{ provider, model, deploymentScope, usageKind, unit, estimatedQuantity },
		reservation.createdAt,
		input.usage,
		now,
	);
}

/** Providers admission for speech calls the API runs itself. */
export function createVoiceBilling(
	input: VoiceBillingSubject & { env: VoiceBillingEnv; nowMs?: () => number },
): VoiceBilling {
	const clock = input.nowMs ?? Date.now;
	return {
		async admit(request) {
			const admitted = await admitVoiceRoute(
				input.env,
				input,
				request,
				clock(),
			);
			if (!admitted) return null;
			const finish = (
				outcome: { usage: VoiceUsageMeasurement } | { reason: string },
			) =>
				finishVoiceUsage(
					input.env,
					{
						organizationId: input.organizationId,
						tediId: input.tediId ?? undefined,
						receipt: admitted.receipt,
						...outcome,
					},
					clock(),
				);
			return {
				...admitted.route,
				hold: {
					settle: (usage) => finish({ usage }),
					release: (reason) => finish({ reason }),
				},
			};
		},
	};
}
