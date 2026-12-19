import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { creditRenewalSentence } from "@tedix/api-contract/schemas/runtime-entitlements";
import { recordBillingProviderUsage } from "@tedix/db/queries/billing/provider-usage";
import {
	releaseBillingServiceCreditReservation,
	reserveBillingServiceCredits,
} from "@tedix/db/queries/billing-service-credits/reservations";
import { settleBillingServiceCreditUsage } from "@tedix/db/queries/billing-service-credits/settlement";
import {
	type BillingServiceCreditDenialCode,
	getBillingServiceCreditSnapshot,
} from "@tedix/db/queries/billing-service-credits/snapshot";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import {
	createDataForSeoClient,
	type DataForSeoClient,
	DataForSeoError,
	type DataForSeoReceipt,
} from "../../integrations/dataforseo/client";
import type { SeoResearchResult } from "../../integrations/dataforseo/research";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

async function getDataForSeoCredential(
	context: BaseContext,
	organizationId: string,
): Promise<{ credential: string; mode: "managed" | "byok" }> {
	// Self-hosted operators can disable managed SEO and use organization-owned
	// DataForSEO keys.
	if (
		context.env.DATAFORSEO_MANAGED_ENABLED === "true" &&
		context.env.DATAFORSEO_API_KEY
	) {
		return {
			credential: context.env.DATAFORSEO_API_KEY,
			mode: "managed",
		};
	}

	const organizationSecret = await getOrgSecret(
		context.db,
		organizationId,
		"DATAFORSEO_API_KEY",
	);
	if (organizationSecret) {
		if (!context.env.SECRETS_MASTER_KEY) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Organization secrets encryption is not configured",
			);
		}
		try {
			return {
				credential: await decryptSecret(
					context.env.SECRETS_MASTER_KEY,
					organizationId,
					organizationSecret.encryptedValue,
				),
				mode: "byok",
			};
		} catch (error) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to decrypt the organization's DataForSEO credential",
				error,
			);
		}
	}

	throw createError(
		ErrorCodes.SERVICE_UNAVAILABLE,
		"Tedix-managed SEO research is temporarily unavailable.",
	);
}

async function recordSeoProviderReceipt(
	context: BaseContext,
	organizationId: string,
	appId: string,
	receipt: DataForSeoReceipt,
	credentialMode: "managed" | "byok",
): Promise<void> {
	const now = new Date().toISOString();
	await recordBillingProviderUsage(context.db, {
		id: crypto.randomUUID(),
		organizationId,
		tediId: context.tediId ?? null,
		providerUsageId: `dataforseo:${receipt.providerTaskId}`,
		provider: "dataforseo",
		model: receipt.endpoint,
		usageKind: "seo_data",
		unit: "units",
		quantity: 1,
		providerCostMicros: receipt.costMicros,
		providerCostQuality: "provider_reported",
		occurredAt: now,
		metadata: {
			appId,
			endpoint: receipt.endpoint,
			path: receipt.path,
			statusCode: receipt.statusCode,
			statusMessage: receipt.statusMessage,
			credentialMode,
			authType: context.authType ?? null,
		},
		now,
	});
}

function providerSucceeded(receipt: DataForSeoReceipt): boolean {
	return (
		receipt.statusCode === 20000 ||
		(receipt.statusMessage?.toLowerCase().includes("no search results") ??
			false)
	);
}

type SeoOperationKey =
	| "research_keywords"
	| "get_serp_results"
	| "get_domain_overview"
	| "get_backlinks_overview";

interface SeoCreditReceipt {
	credentialMode: "managed" | "byok";
	rateCardId: string | null;
	creditsDebited: number;
	creditsRemaining: number | null;
}

function seoReservationIdempotencyKey(
	context: BaseContext,
	organizationId: string,
	operationKey: SeoOperationKey,
): string {
	const callerKey =
		context.headers.get("idempotency-key") ??
		context.headers.get("x-idempotency-key") ??
		context.headers.get("x-tedix-workflow-call-id");
	return [
		"seo",
		organizationId,
		operationKey,
		callerKey?.trim() || crypto.randomUUID(),
	].join(":");
}

function mapCreditDenial(
	code: BillingServiceCreditDenialCode,
	periodEnd?: string | null,
): never {
	const renews = creditRenewalSentence(periodEnd);
	const limitOwner =
		"An organization owner or admin can raise or remove the limit in the organization's service-credit controls.";
	const messages: Record<BillingServiceCreditDenialCode, string> = {
		billing_not_configured: "Billing is not configured for this tenant.",
		subscription_inactive:
			"SEO research is unavailable because the tenant subscription is inactive.",
		billing_period_inactive:
			"SEO research is unavailable outside the active billing period.",
		monthly_credit_limit_reached: `This month's Tedix credits are used up. ${renews} An organization owner can buy a top-up or turn on pay-as-you-go in Billing.`,
		tedi_monthly_credit_cap_reached: `This tedi reached the monthly credit cap an admin set for it. ${renews} An organization owner or admin can raise the cap in Billing > Usage > Usage by tedi and member.`,
		member_monthly_credit_cap_reached: `You reached the monthly credit cap an admin set for you. ${renews} An organization owner or admin can raise the cap or grant you extra credits in Billing > Usage > Usage by tedi and member.`,
		service_disabled: "SEO research is disabled for this tenant.",
		rate_card_unavailable: "SEO research pricing is temporarily unavailable.",
		request_already_reserved:
			"This SEO request is already in progress. Reuse the original result instead of submitting it again.",
		request_already_settled:
			"This SEO request was already completed. Reuse the original result instead of submitting it again.",
		service_monthly_credit_limit: `The tenant's monthly SEO credit limit was reached. ${renews} ${limitOwner}`,
		service_tedi_credit_limit: `This tedi's monthly SEO credit limit was reached. ${renews} ${limitOwner}`,
		provider_cost_limit: `The tenant's monthly managed SEO provider-spend safety limit was reached. ${renews} ${limitOwner}`,
	};
	throw createError(
		code === "rate_card_unavailable"
			? ErrorCodes.SERVICE_UNAVAILABLE
			: code === "request_already_reserved" ||
				  code === "request_already_settled"
				? ErrorCodes.CONFLICT
				: ErrorCodes.FORBIDDEN,
		`${messages[code]} (${code})`,
	);
}

export async function runSeoResearch<T>(
	context: BaseContext,
	organizationId: string,
	appId: string,
	operationKey: SeoOperationKey,
	execute: (client: DataForSeoClient) => Promise<SeoResearchResult<T>>,
): Promise<{ result: SeoResearchResult<T>; billing: SeoCreditReceipt }> {
	const resolved = await getDataForSeoCredential(context, organizationId);
	if (resolved.mode === "byok") {
		const client = createDataForSeoClient({
			credential: resolved.credential,
			recordReceipt: (receipt) =>
				recordSeoProviderReceipt(
					context,
					organizationId,
					appId,
					receipt,
					"byok",
				),
		});
		return {
			result: await execute(client),
			billing: {
				credentialMode: "byok",
				rateCardId: null,
				creditsDebited: 0,
				creditsRemaining: null,
			},
		};
	}

	const nowMs = Date.now();
	const decision = await reserveBillingServiceCredits(context.db, {
		id: crypto.randomUUID(),
		organizationId,
		tediId: context.tediId ?? null,
		userId: context.authType === "tedi" ? null : (context.user?.sub ?? null),
		serviceKey: "seo",
		operationKey,
		idempotencyKey: seoReservationIdempotencyKey(
			context,
			organizationId,
			operationKey,
		),
		expiresAt: new Date(nowMs + 10 * 60 * 1_000).toISOString(),
		metadata: {
			appId,
			authType: context.authType ?? null,
			externalAgentSessionId: context.externalAgentSessionId ?? null,
		},
		now: new Date(nowMs).toISOString(),
	});
	if (!decision.allowed)
		return mapCreditDenial(decision.code, decision.snapshot?.periodEnd);
	if (decision.replayed) return mapCreditDenial("request_already_reserved");

	const { reservation } = decision;
	const client = createDataForSeoClient({
		credential: resolved.credential,
		recordReceipt: async (receipt) => {
			await settleBillingServiceCreditUsage(context.db, {
				id: crypto.randomUUID(),
				reservationId: reservation.id,
				organizationId,
				tediId: context.tediId ?? null,
				providerUsageId: `dataforseo:${receipt.providerTaskId}`,
				provider: "dataforseo",
				model: receipt.endpoint,
				providerCostMicros: receipt.costMicros,
				providerCostQuality: "provider_reported",
				providerSucceeded: providerSucceeded(receipt),
				occurredAt: new Date().toISOString(),
				metadata: {
					appId,
					endpoint: receipt.endpoint,
					path: receipt.path,
					statusCode: receipt.statusCode,
					statusMessage: receipt.statusMessage,
					authType: context.authType ?? null,
				},
				now: new Date().toISOString(),
			});
		},
	});

	let result: SeoResearchResult<T>;
	try {
		result = await execute(client);
	} catch (error) {
		try {
			await releaseBillingServiceCreditReservation(context.db, {
				reservationId: reservation.id,
				organizationId,
				reason: "provider_call_failed",
				now: new Date().toISOString(),
			});
		} catch {
			// Preserve the original provider error if cleanup fails.
		}
		throw error;
	}

	let creditsRemaining: number | null = null;
	try {
		const snapshot = await getBillingServiceCreditSnapshot(
			context.db,
			organizationId,
			"seo",
			new Date().toISOString(),
		);
		creditsRemaining = snapshot?.availableCredits ?? null;
	} catch {
		// The research is already paid for. Return it without a balance.
	}

	return {
		result,
		billing: {
			credentialMode: "managed",
			rateCardId: reservation.rateCardId,
			creditsDebited: reservation.creditsReserved,
			creditsRemaining,
		},
	};
}

export function providerReceipt(
	receipt: DataForSeoReceipt,
	billing: SeoCreditReceipt,
) {
	return {
		provider: "dataforseo" as const,
		providerTaskId: receipt.providerTaskId,
		endpoint: receipt.endpoint,
		costMicros: receipt.costMicros,
		statusCode: receipt.statusCode,
		statusMessage: receipt.statusMessage,
		billing,
	};
}

export function mapDataForSeoError(error: unknown): never {
	if (error instanceof DataForSeoError) {
		throw baseErrorConstructors.BAD_GATEWAY({
			message: error.message,
			data: {
				provider: "dataforseo",
				providerStatusCode: error.providerStatusCode,
				recoveryAction: error.recoveryAction,
				receipt: error.receipt,
			},
		});
	}
	throw error;
}
