/** Billing overview, own credit caps, plan and top-up catalogs, purchases, payment details and invoices. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { listPurchasedCreditPacks } from "@tedix/db/queries/billing/dashboard";
import { getWorkstationCostCoverage } from "@tedix/db/queries/billing/workstation-cost-coverage";
import {
	BILLING_CATALOG_PLAN_KEYS,
	type BillingCatalogPlan,
	BillingPlanPricingMetadataSchema,
} from "@tedix/api-contract/schemas/billing";
import { TOP_UP_VALID_MONTHS } from "@tedix/api-contract/utils/credit-pricing";
import {
	creditRefusalReason,
	unspentCredits,
} from "@tedix/db/queries/billing/credit-pool";
import { listActiveTopUpPacks } from "@tedix/db/queries/billing/top-up-packs";
import {
	activeAgentsAmountMicros,
	getPlanAgentPricing,
	listActiveBillingAgents,
} from "@tedix/db/queries/billing/active-agents";
import { getActiveBillingPlanByKey } from "@tedix/db/queries/billing/plans";
import { countActiveBuilderSeats } from "@tedix/db/queries/member-seats";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { WalletCreditRuns } from "@tedix/api-contract/schemas/billing-wallet";
import { walletRpc } from "../../../lib/wallet-rpc";
import { nameCreditRuns } from "../../../services/credit-runs";
import { resolveStripeEnvironment } from "../../../lib/stripe-environment";
import { adoptSharedSealedLogPartitions } from "../../../services/shared-sealed-log-partitions";
import {
	callerReceivesBillingFigures,
	withAuthorization,
	withPrivateBillingFigures,
} from "../../orpc-authorization";
import { withFleetAuthority } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import { getRequestOrganizationMembership } from "../../org-membership";
import { memberCreditUserId, MY_CREDITS_SCOPE } from "../../human-panel-access";
import {
	getStripeBillingCustomer,
	readCreditAllowance,
	readMyCredits,
	unblockAction,
} from "./account-helpers";
import { NOMINAL_TURN_CREDITS } from "@tedix/api-contract/schemas/billing-credits";
import { requireManagedSettlement } from "./authority";
import { readWeeklyUsage } from "../../../services/weekly-usage";
import { workspaceRuntime } from "../../../services/workspace-runtime";
import {
	os,
	readBillingCredits,
	requireCreditPool,
	billingOrganization,
} from "./shared";

export const listTopUpPurchasesContract = os.listTopUpPurchases
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withPrivateBillingFigures)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context }) => {
		return listPurchasedCreditPacks(context.db, billingOrganization(context));
	});

export const getPaymentDetailsContract = os.getPaymentDetails
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withPrivateBillingFigures)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context }) => {
		const billing = await getStripeBillingCustomer(context);
		if (!billing) return { email: null, method: null };
		const { stripe, customerId, subscriptionId } = billing;
		const [customer, subscription] = await Promise.all([
			stripe.customers.retrieve(customerId, {
				expand: ["invoice_settings.default_payment_method"],
			}),
			subscriptionId
				? stripe.subscriptions.retrieve(subscriptionId, {
						expand: ["default_payment_method"],
					})
				: null,
		]);
		if (customer.deleted) return { email: null, method: null };
		const method =
			subscription?.default_payment_method ??
			customer.invoice_settings.default_payment_method;
		const paymentMethod = typeof method === "object" ? method : null;
		const card = paymentMethod?.card;
		const bankAccount =
			paymentMethod?.sepa_debit ??
			paymentMethod?.us_bank_account ??
			paymentMethod?.bacs_debit;
		return {
			email: customer.email,
			method: card
				? `${card.brand.toUpperCase()} ending in ${card.last4}`
				: bankAccount?.last4
					? `Bank account ending in ${bankAccount.last4}`
					: method || customer.default_source
						? "Payment method on file"
						: null,
		};
	});

export const listInvoicesContract = os.listInvoices
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withPrivateBillingFigures)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		const billing = await getStripeBillingCustomer(context);
		if (!billing) return { invoices: [], nextCursor: null };
		const page = await billing.stripe.invoices.list({
			customer: billing.customerId,
			limit: 25,
			starting_after: input.cursor,
		});
		return {
			invoices: page.data
				.filter((invoice) => invoice.status !== "draft")
				.map((invoice) => ({
					id: invoice.id,
					number: invoice.number,
					issuedAt: new Date(
						(invoice.status_transitions.finalized_at ?? invoice.created) * 1000,
					).toISOString(),
					amountMinor: invoice.total,
					currency: invoice.currency,
					url: invoice.hosted_invoice_url ?? null,
				})),
			nextCursor: page.has_more ? (page.data.at(-1)?.id ?? null) : null,
		};
	});

export const getOverviewContract = os.getOverview
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:read", "billing:read"))
	.handler(async ({ context }) => {
		requireManagedSettlement(context);
		const { env, organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const now = new Date().toISOString();
		const [snapshot, shareSealedLogPartitions] = await Promise.all([
			requireCreditPool(context, organizationId, now),
			adoptSharedSealedLogPartitions(env),
		]);
		const [
			credits,
			workstationCostCoverage,
			agentItems,
			agentPricing,
			builderCount,
		] = await Promise.all([
			readBillingCredits(context, organizationId, snapshot),
			getWorkstationCostCoverage(context.db, {
				organizationId,
				periodStart: snapshot.periodStart,
				periodEnd: snapshot.periodEnd,
			}),
			listActiveBillingAgents(context.db, {
				organizationId,
				periodStart: snapshot.periodStart,
				periodEnd: snapshot.periodEnd,
			}),
			getPlanAgentPricing(context.db, snapshot.planVersionId),
			countActiveBuilderSeats(context.db, organizationId),
		]);
		await shareSealedLogPartitions();
		// Same rule as the admission gate, asked about one typical turn. Credits
		// only set aside for work in progress come back, so they do not block.
		const blockingReason = creditRefusalReason(
			{
				...snapshot,
				availableCredits: unspentCredits({
					...credits,
					payAsYouGo: {
						...snapshot.payAsYouGo,
						spentMicros: credits.payAsYouGo.spentMicros,
					},
				}),
			},
			{ now, credits: NOMINAL_TURN_CREDITS },
		);
		const stripeEnvironment = resolveStripeEnvironment(env);
		const usesStripe = snapshot.stripeEnvironment === stripeEnvironment;
		return {
			stripeEnvironment,
			account: {
				status: snapshot.status,
				billingMode: snapshot.billingMode,
				periodStart: snapshot.periodStart,
				periodEnd: snapshot.periodEnd,
				accessEndsAt: snapshot.accessEndsAt,
				hasStripeCustomer: usesStripe && snapshot.stripeCustomerId !== null,
				hasIncludedCreditsOverride: snapshot.includedCreditsOverride !== null,
				hasPaidPlan:
					(snapshot.status === "active" || snapshot.status === "past_due") &&
					(snapshot.billingMode === "invoice" ||
						(snapshot.billingMode === "stripe" &&
							usesStripe &&
							!!snapshot.stripeSubscriptionId)),
			},
			plan: {
				key: snapshot.planKey,
				name: snapshot.planName,
				priceMicros: snapshot.planPriceMicros,
				currency: "eur" as const,
				includedCredits: snapshot.includedCredits,
			},
			builderCount,
			agents: {
				activeCount: agentItems.length,
				unitPriceMicros: agentPricing.activeAgentMicros,
				amountMicros: activeAgentsAmountMicros(agentItems.length, agentPricing),
				currency: "eur" as const,
				items: agentItems,
			},
			credits,
			admission: {
				available: blockingReason === null,
				blockingReason,
				unblockAction: unblockAction(blockingReason, snapshot),
			},
			workstationCostCoverage,
		};
	});

export const getMyCreditsContract = os.getMyCredits
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withPrivateBillingFigures)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Every organization member reads only their own credit cap",
			},
			MY_CREDITS_SCOPE,
		),
	)
	.handler(async ({ context }) => {
		const organizationId = billingOrganization(context);
		const userId = memberCreditUserId(context);
		if (!userId) {
			throw baseErrorConstructors.FORBIDDEN({
				message: "Only a signed-in member has a member credit cap",
			});
		}
		return readMyCredits(context, organizationId, userId);
	});

export const getWeeklyUsageContract = os.getWeeklyUsage
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withPrivateBillingFigures)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Billing access reads the organization; other members read only their own use",
			},
			MY_CREDITS_SCOPE,
		),
	)
	.handler(async ({ context, input }) => {
		const organizationId = billingOrganization(context);
		requireManagedSettlement(context);
		const userId = memberCreditUserId(context) ?? null;
		const scope = callerReceivesBillingFigures(context)
			? "organization"
			: "own";
		if (scope === "own" && !userId) {
			throw baseErrorConstructors.FORBIDDEN({
				message: "Only a signed-in member can read their own use",
			});
		}
		return readWeeklyUsage({
			db: context.db,
			runtime: workspaceRuntime(context.env),
			organizationId,
			scope,
			userId,
			week: input.week,
		});
	});

export const getCreditRunsContract = os.getCreditRuns
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withPrivateBillingFigures)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"An owner reads the organization's runs; every other member only their own",
			},
			MY_CREDITS_SCOPE,
		),
	)
	.handler(async ({ context }) => {
		const organizationId = billingOrganization(context);
		const userId = memberCreditUserId(context);
		if (!userId) {
			throw baseErrorConstructors.FORBIDDEN({
				message: "Only a signed-in member can read credit charges",
			});
		}
		const [snapshot, member] = await Promise.all([
			requireCreditPool(context, organizationId, new Date().toISOString()),
			!context.crossTenantOverrideActive &&
			callerReceivesBillingFigures(context)
				? getRequestOrganizationMembership(context, organizationId, userId)
				: null,
		]);
		const owner =
			member?.status === "active" &&
			member.kind === "human" &&
			member.role === "owner";
		const ownOnly = owner ? null : userId;
		const runs = (await walletRpc(context.env)
			.wallet(organizationId, "credit-runs", {
				periodStart: snapshot.periodStart,
				...(snapshot.usageResetThroughMs != null && {
					usageResetThroughMs: snapshot.usageResetThroughMs,
				}),
				userId: ownOnly,
			})
			.catch((error: unknown) => {
				console.error("[billing] credit runs read failed", {
					exception: error instanceof Error ? error.name : typeof error,
				});
				throw baseErrorConstructors.SERVICE_UNAVAILABLE({
					message: "Credit charges are unavailable right now",
				});
			})) as WalletCreditRuns;
		return nameCreditRuns(context.db, organizationId, ownOnly, runs);
	});

export const getTediCreditsContract = os.getTediCredits
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("tedis:read", "billing:read"))
	.handler(async ({ context, input }) => {
		const organizationId = billingOrganization(context);
		const tedi = await getTediByIdForOrganization(
			context.db,
			input.tediId,
			organizationId,
		);
		if (!tedi) {
			throw baseErrorConstructors.NOT_FOUND({ message: "Tedi not found" });
		}
		return readCreditAllowance(context, organizationId, {
			kind: "tedi",
			key: tedi.id,
		});
	});

export const listPlansContract = os.listPlans
	.use(withAuth)
	.use(withFleetAuthority)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The plan catalog is readable by every organization member",
			},
			"billing:read",
		),
	)
	.handler(async ({ context }) => {
		requireManagedSettlement(context);
		const now = new Date().toISOString();
		const plans = await Promise.all(
			BILLING_CATALOG_PLAN_KEYS.map((planKey) =>
				getActiveBillingPlanByKey(context.db, planKey, now),
			),
		);
		// A plan version without seat and agent prices is not on sale.
		return plans.flatMap((plan): BillingCatalogPlan[] => {
			const pricing = BillingPlanPricingMetadataSchema.safeParse(
				plan?.metadata.pricing,
			);
			if (!plan || !pricing.success) return [];
			return [
				{
					key: plan.planKey,
					name: plan.name,
					priceMicros: plan.monthlyPriceMicros,
					currency: "eur",
					includedCredits: plan.includedMonthlyCredits,
					allowOverage: plan.allowOverage,
					pricing: {
						...pricing.data,
						organizationFeeMicros: plan.monthlyPriceMicros,
					},
				},
			];
		});
	});

export const listTopUpPacksContract = os.listTopUpPacks
	.use(withAuth)
	.use(withFleetAuthority)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The top-up catalog is readable by every organization member",
			},
			"billing:read",
		),
	)
	.handler(async ({ context }) => {
		requireManagedSettlement(context);
		const packs = await listActiveTopUpPacks(context.db, {
			stripeEnvironment: resolveStripeEnvironment(context.env),
			now: new Date().toISOString(),
		});
		return packs.map((pack) => ({
			packKey: pack.packKey,
			credits: pack.credits,
			priceMicros: pack.priceMicros,
			currency: "eur" as const,
			validMonths: TOP_UP_VALID_MONTHS as 12,
		}));
	});
