import { implement } from "@orpc/server";
import { webSearchContract } from "@tedix/api-contract/contracts/web-search";
import {
	resolveWebSearchAccess,
	WebSearchPolicySchema,
	WEB_SEARCH_EXECUTE_SCOPE,
	WEB_SEARCH_PROVIDER_COST_MICROS,
} from "@tedix/api-contract/schemas/web-search";
import {
	releaseBillingServiceCreditReservation,
	reserveBillingServiceCredits,
} from "@tedix/db/queries/billing-service-credits/reservations";
import { settleBillingServiceCreditUsage } from "@tedix/db/queries/billing-service-credits/settlement";
import type { BillingServiceCreditDenialCode } from "@tedix/db/queries/billing-service-credits/snapshot";
import { creditRenewalSentence } from "@tedix/api-contract/schemas/runtime-entitlements";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import { emitCallCostDataPoints } from "../../lib/analytics-engine-call-costs";
import { getConnectionProviderById } from "@tedix/db/queries/connection-providers";
import { runWebSearch } from "../../services/web-search";
import { admitWebSearchRoute } from "../../services/web-search-admission";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { resolveCredentialChain } from "./connections/policy-resolution";
import { withOrg } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { withAuthorization } from "../orpc-authorization";

const webSearchOs = implement(webSearchContract).$context<BaseContext>();
// Machine plane: the dedicated scope the tedi runtime delegates over its
// service binding (`TEDI_RUNTIME_SERVICE_BINDING_SCOPES`). Human plane: no
// person calls this; the handler refuses every caller without a tedi identity.
const searchOs = webSearchOs.use(withAuth).use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Web search runs only for the calling tedi, verified inside the caller's organization",
		},
		WEB_SEARCH_EXECUTE_SCOPE,
	),
);

/**
 * Why a search was not admitted, in words the tedi can pass on: monthly
 * limits name the day they renew (`periodEnd`) and who can lift them.
 */
export function webSearchCreditMessage(
	code: BillingServiceCreditDenialCode,
	periodEnd: string | null | undefined,
): string {
	const renews = creditRenewalSentence(periodEnd);
	switch (code) {
		case "monthly_credit_limit_reached":
			return `This month's Tedix credits are used up. ${renews} An organization owner can buy a top-up or turn on pay-as-you-go in Billing.`;
		case "tedi_monthly_credit_cap_reached":
			return `This tedi reached the monthly credit cap an admin set for it. ${renews} An organization owner or admin can raise the cap in Billing > Usage > Usage by tedi and member.`;
		case "member_monthly_credit_cap_reached":
			return `The monthly credit cap an admin set was reached. ${renews} An organization owner or admin can raise the cap or grant extra credits in Billing > Usage > Usage by tedi and member.`;
		case "service_disabled":
			return "Web search is turned off for this organization.";
		case "service_monthly_credit_limit":
		case "service_tedi_credit_limit":
			return `The monthly web search credit limit was reached. ${renews} An organization owner or admin can raise or remove the limit in the organization's service-credit controls.`;
		case "provider_cost_limit":
			return `The organization's monthly web search spending limit was reached. ${renews} An organization owner or admin can raise or remove the limit in the organization's service-credit controls.`;
		case "rate_card_unavailable":
			return "Web search pricing is temporarily unavailable.";
		default:
			return "Web search is not available for this organization's billing account.";
	}
}

const search = searchOs.search
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const tediId = context.tediId;
		if (!tediId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Web search runs for a tedi credential only",
			);
		}
		const [tedi, organization] = await Promise.all([
			getTediByIdForOrganization(context.db, tediId, orgId),
			getOrganizationById(context.db, orgId),
		]);
		if (!tedi || tedi.retiredAt !== null || !organization) {
			throw createError(ErrorCodes.FORBIDDEN, "Access denied to this tedi");
		}
		const access = resolveWebSearchAccess({
			organization: organization.metadata?.webSearch,
			tediPolicy: tedi.toolPolicy?.webSearch,
			runtimeTools: tedi.toolPolicy?.runtimeTools,
		});
		if (!access.enabled) {
			return {
				status: "disabled" as const,
				message: "Web search is not enabled for this tedi.",
			};
		}
		const policy = WebSearchPolicySchema.parse(
			organization.metadata?.webSearch,
		);
		const withTedixCredits: NonNullable<
			Parameters<typeof runWebSearch>[0]["withTedixCredits"]
		> = async (run) => {
			if (context.env.TEDIX_BILLING_SETTLEMENT_MODE !== "managed") return run();
			const nowMs = Date.now();
			const reservationId = crypto.randomUUID();
			const decision = await reserveBillingServiceCredits(context.db, {
				id: reservationId,
				organizationId: orgId,
				tediId,
				serviceKey: "web_search",
				operationKey: "search",
				idempotencyKey: `web-search:${reservationId}`,
				expiresAt: new Date(nowMs + 10 * 60 * 1_000).toISOString(),
				metadata: { runId: input.runId ?? null },
				now: new Date(nowMs).toISOString(),
			});
			if (!decision.allowed)
				return {
					output: {
						status: "unavailable",
						message: webSearchCreditMessage(
							decision.code,
							decision.snapshot?.periodEnd,
						),
					},
				};
			let attempt: Awaited<ReturnType<typeof run>> | undefined;
			try {
				attempt = await run();
				return attempt;
			} finally {
				const now = new Date().toISOString();
				try {
					if (attempt?.output.status === "ok")
						await settleBillingServiceCreditUsage(context.db, {
							id: crypto.randomUUID(),
							reservationId,
							organizationId: orgId,
							tediId,
							providerUsageId: `web-search:${reservationId}`,
							provider: "ai-gateway",
							model: "web-search",
							providerCostMicros: WEB_SEARCH_PROVIDER_COST_MICROS,
							providerCostQuality: "estimated",
							providerSucceeded: true,
							occurredAt: now,
							metadata: { runId: input.runId ?? null },
							now,
						});
					else
						await releaseBillingServiceCreditReservation(context.db, {
							reservationId,
							organizationId: orgId,
							reason: `search_${attempt?.output.status ?? "threw"}`,
							now,
						});
				} catch (error) {
					// An unsettled hold expires on its own.
					console.error("[web-search] credit settlement failed", {
						organizationId: orgId,
						reservationId,
						exception: safeExceptionTopology(error),
					});
				}
			}
		};
		return runWebSearch({
			policy,
			admit: (provider, afterTenant) =>
				admitWebSearchRoute({
					db: context.db,
					env: context.env,
					organizationId: orgId,
					provider,
					afterTenant,
					resolveCredential: async (ownProvider) => {
						if (!organization.descopeTenantId) return null;
						const registered = await getConnectionProviderById(
							context.db,
							`${ownProvider}-api-key`,
						);
						if (!registered?.descopeAppId) return null;
						const credential = await resolveCredentialChain(context, {
							organizationId: orgId,
							descopeTenantId: organization.descopeTenantId,
							providerId: registered.descopeAppId,
							scope: "tenant",
						});
						return credential.accessToken;
					},
				}),
			withTedixCredits,
			query: input.query,
			limit: Math.min(input.limit ?? access.maxResults, access.maxResults),
			organizationId: orgId,
			tediId,
			runId: input.runId ?? null,
			recordReceipt: async (row) => {
				const inserted = await insertCallCosts(context.db, [row]);
				emitCallCostDataPoints(
					context.env.D1_REQUESTS,
					inserted.map(callCostAnalyticsEvent),
				);
			},
		});
	});

export const webSearchContractRouter = webSearchOs.router({ search });
