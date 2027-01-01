/**
 * Billing Router
 * Stripe Checkout, Customer Portal, Tedix credits and the billing overview.
 * Usage is billed and limited in Tedix credits (1 credit = EUR 0.01) from one
 * monthly pool per organization.
 */

import {
	createCheckoutContract,
	createPortalContract,
	createTopUpCheckoutContract,
	previewCheckoutContract,
} from "./billing/checkout";
import {
	getAgentUsageContract,
	getCloudflareUsageContract,
	getDailyUsageContract,
} from "./billing/usage";
import { getUsageLimitsContract } from "./billing/usage-limits";
import {
	getCreditRunsContract,
	getMyCreditsContract,
	getWeeklyUsageContract,
	getOverviewContract,
	getTediCreditsContract,
	getPaymentDetailsContract,
	listInvoicesContract,
	listPlansContract,
	listTopUpPacksContract,
	listTopUpPurchasesContract,
} from "./billing/account";
import {
	resetCreditUsageContract,
	setCreditCapsContract,
	topUpMemberContract,
} from "./billing/budgets";
import {
	setPayAsYouGoContract,
	setServiceCreditControlsContract,
} from "./billing/service-credit-controls";
import {
	assignInternalPlanContract,
	correctBillingPeriodContract,
	endInternalPlanContract,
	grantTopUpCreditsContract,
	setAccountCreditsContract,
} from "./billing/credits";
import {
	getCloudflareCostsContract,
	getPlatformCostMarginContract,
	listHistoricalExposuresContract,
	listProviderModelRatesContract,
	publishProviderModelRateContract,
	recordHistoricalFreshDecisionContract,
	recordProviderCostEvidenceContract,
	recordProviderReconciliationContract,
	recordVoiceProviderUsageContract,
	revokeHistoricalFreshDecisionContract,
	revokeHistoricalFreshExecutionContract,
} from "./billing/provider-spend";
import {
	grantUsageResetContract,
	listUsageResetsContract,
	useUsageResetContract,
} from "./billing/usage-resets";
import { os } from "./billing/shared";

export const billingContractRouter = os.router({
	getCloudflareCosts: getCloudflareCostsContract,
	getPlatformCostMargin: getPlatformCostMarginContract,
	revokeHistoricalFreshExecution: revokeHistoricalFreshExecutionContract,
	listHistoricalExposures: listHistoricalExposuresContract,
	recordHistoricalFreshDecision: recordHistoricalFreshDecisionContract,
	revokeHistoricalFreshDecision: revokeHistoricalFreshDecisionContract,
	listProviderModelRates: listProviderModelRatesContract,
	publishProviderModelRate: publishProviderModelRateContract,
	createCheckout: createCheckoutContract,
	previewCheckout: previewCheckoutContract,
	createTopUpCheckout: createTopUpCheckoutContract,
	createPortal: createPortalContract,
	getOverview: getOverviewContract,
	getCreditRuns: getCreditRunsContract,
	getMyCredits: getMyCreditsContract,
	getWeeklyUsage: getWeeklyUsageContract,
	getTediCredits: getTediCreditsContract,
	getDailyUsage: getDailyUsageContract,
	getAgentUsage: getAgentUsageContract,
	getCloudflareUsage: getCloudflareUsageContract,
	getUsageLimits: getUsageLimitsContract,
	listTopUpPurchases: listTopUpPurchasesContract,
	getPaymentDetails: getPaymentDetailsContract,
	listInvoices: listInvoicesContract,
	listPlans: listPlansContract,
	listTopUpPacks: listTopUpPacksContract,
	setCreditCaps: setCreditCapsContract,
	topUpMember: topUpMemberContract,
	resetCreditUsage: resetCreditUsageContract,
	grantUsageReset: grantUsageResetContract,
	listUsageResets: listUsageResetsContract,
	useUsageReset: useUsageResetContract,
	setPayAsYouGo: setPayAsYouGoContract,
	setAccountCredits: setAccountCreditsContract,
	recordVoiceProviderUsage: recordVoiceProviderUsageContract,
	grantTopUpCredits: grantTopUpCreditsContract,
	assignInternalPlan: assignInternalPlanContract,
	endInternalPlan: endInternalPlanContract,
	correctBillingPeriod: correctBillingPeriodContract,
	setServiceCreditControls: setServiceCreditControlsContract,
	recordProviderCostEvidence: recordProviderCostEvidenceContract,
	recordProviderReconciliation: recordProviderReconciliationContract,
});
