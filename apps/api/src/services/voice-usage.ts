/**
 * Voice credit accounting: reserve credits for a Tedix-paid attempt, then
 * settle or release it, or write the tenant-paid ledger row of an own-key call.
 */

import { coreDb } from "@tedix/db/core-store/scope";
import { type DbClient } from "@tedix/db/client";
import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import { WORKERS_AI_KEY_ORIGIN } from "@tedix/api-contract/schemas/provider-execution";
import { PROVIDER_VOICE_GATEWAY_ID } from "@tedix/db/queries/billing/provider-key-spend";
import { getVoiceBillingReservation } from "@tedix/db/queries/billing/reservation-reads";
import {
	releaseBillingReservation,
	reserveBillingUsage,
} from "@tedix/db/queries/billing/reservations";
import { settleBillingUsage } from "@tedix/db/queries/billing/settlement";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import type { BillingUsageSource } from "@tedix/db/schema/billing-usage";
import type {
	RuntimeVoiceCompletion,
	RuntimeVoiceReceipt,
	VoiceRoute,
	VoiceUsageMeasurement,
} from "@tedix/voice/billing";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import { resolveBillingSettlementMode } from "../lib/billing-settlement-mode";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { resolveStripeEnvironment } from "../lib/stripe-environment";
import {
	assertQuantity,
	priceOwnKeyUnits,
	priceUnits,
	type VoiceBillingEnv,
	type VoiceBillingSubject,
	type VoiceCreditAttempt,
	VoiceCreditRefusal,
} from "./voice-credit-pricing";

/** Same hold lifetime as kernel and runtime inference reservations. */
const VOICE_HOLD_MS = 10 * 60 * 1_000;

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

async function releaseFailedVoiceReservation(
	db: DbClient,
	organizationId: string,
	reservationId: string,
	now: string,
	reason: "invalid_metadata" | "settlement_unpriced",
	error: Error,
): Promise<never> {
	await releaseBillingReservation(db, {
		organizationId,
		reservationId,
		now,
		reason,
	});
	console.error({
		event: "voice_settlement_failed",
		reason,
		exception: safeExceptionTopology(error),
	});
	throw error;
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
		return releaseFailedVoiceReservation(
			db,
			subject.organizationId,
			reservationId,
			now,
			"settlement_unpriced",
			new Error(
				`Voice rate no longer resolves for ${attempt.provider}/${attempt.model}: ${priced.reason}`,
			),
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
	} = reservation.metadata ?? {};
	if (
		(provider !== "azure-openai" && provider !== "workers-ai") ||
		typeof model !== "string" ||
		typeof deploymentScope !== "string" ||
		typeof estimatedQuantity !== "number" ||
		!(
			((usageKind === "voice_stt" || usageKind === "voice_live") &&
				unit === "seconds") ||
			(usageKind === "voice_tts" && unit === "characters")
		)
	)
		return releaseFailedVoiceReservation(
			db,
			reservation.organizationId,
			reservation.id,
			now,
			"invalid_metadata",
			new Error("Invalid voice reservation metadata"),
		);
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
