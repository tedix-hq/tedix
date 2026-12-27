import { osApi } from "@/lib/api";
import type { BillingUsageWindow } from "@tedix/api-contract/schemas/billing";
import { osQuery, type ClientInput } from "@/lib/os-query-options";

/** Totals, daily cost history and recommendations for the tedi Efficiency card. */
export const tediUsageQueryOptions = (
	tediId: string,
	period: NonNullable<
		ClientInput<typeof osApi.tediUsage.getTediUsage>["period"]
	>,
) => osQuery.tediUsage.getTediUsage.queryOptions({ input: { tediId, period } });

/** Per-run USD comes from `tedi_call_costs` rows, grouped by runId client-side. */
export const tediCallCostsQueryOptions = (
	tediId: string,
	period: NonNullable<
		ClientInput<typeof osApi.tediUsage.getCallCosts>["period"]
	>,
) => osQuery.tediUsage.getCallCosts.queryOptions({ input: { tediId, period } });

/** The Usage page's figures for one period. */
export const agentUsageQueryOptions = (
	period: ClientInput<typeof osApi.billing.getAgentUsage>["period"],
) => osQuery.billing.getAgentUsage.queryOptions({ input: { period } });

/** Cloudflare's bill for one period; null unless a platform operator asks. */
export const cloudflareUsageQueryOptions = (
	period: ClientInput<typeof osApi.billing.getCloudflareUsage>["period"],
) => osQuery.billing.getCloudflareUsage.queryOptions({ input: { period } });

/** Billing-grade cost attribution for the billing page's "Where the money went". */
export const costDrilldownQueryOptions = (
	organizationId: string,
	period: NonNullable<
		ClientInput<typeof osApi.orgUsage.getCostDrilldown>["period"]
	>,
) =>
	osQuery.orgUsage.getCostDrilldown.queryOptions({
		input: { organizationId, period },
	});

/** Newest itemised calls under "Where the money went"; kept small because large orgs' ledger reads have timed out. */
const COST_LEDGER_LIMIT = 50;

export const costLedgerQueryOptions = (
	organizationId: string,
	period: NonNullable<
		ClientInput<typeof osApi.orgUsage.getBillingLedger>["period"]
	>,
) =>
	osQuery.orgUsage.getBillingLedger.queryOptions({
		input: { organizationId, period, limit: COST_LEDGER_LIMIT },
	});

/** Canvas' compute chip and the Compute surface share one posture fetch. */
export const computePostureQueryOptions = (
	window: NonNullable<ClientInput<typeof osApi.osCompute.posture>["window"]>,
) => osQuery.osCompute.posture.queryOptions({ input: { window } });

/**
 * The billing catalog backing the subscription section. The procedure declares
 * no `.input()`, so /admin/organization and /admin/billing share one cache row.
 */
export const billingPlansQueryOptions = () =>
	osQuery.billing.listPlans.queryOptions({});

/** Entitlement, balance, period totals, and plan limits — no `.input()`. */
export const billingOverviewQueryOptions = () =>
	osQuery.billing.getOverview.queryOptions({});

/**
 * Usage limit resets an organization can use, and their history. Without an
 * id it reads the open organization; only platform admins may name another.
 */
export const billingUsageResetsQueryOptions = (organizationId?: string) =>
	osQuery.billing.listUsageResets.queryOptions(
		organizationId ? { input: { organizationId } } : {},
	);

/** The signed-in member's own cap and renewal; needs no billing access. */
export const myCreditsQueryOptions = () =>
	osQuery.billing.getMyCredits.queryOptions({});

/** One tedi's own cap and renewal, for its page. */
export const tediCreditsQueryOptions = (tediId: string) =>
	osQuery.billing.getTediCredits.queryOptions({ input: { tediId } });

/** Each UTC day's credits and share of the monthly allowance, by credit kind. */
export const billingDailyUsageQueryOptions = (window: BillingUsageWindow) =>
	osQuery.billing.getDailyUsage.queryOptions({ input: { window } });

/** One-time credit packs an owner can buy; no `.input()`. */
export const billingTopUpPacksQueryOptions = () =>
	osQuery.billing.listTopUpPacks.queryOptions({});

/**
 * The MCP payment ledger backing /admin/payments. The complete validated
 * input — filters included — is the cache identity, so the route loader and
 * the surface must build it through the same `admin-payments-search.ts`
 * input builders.
 */
export const mcpPaymentsEventsQueryOptions = (
	input: ClientInput<typeof osApi.mcpPayments.listEvents>,
) => osQuery.mcpPayments.listEvents.queryOptions({ input });

export const mcpPaymentsSpendSummaryQueryOptions = (
	input: ClientInput<typeof osApi.mcpPayments.spendSummary>,
) => osQuery.mcpPayments.spendSummary.queryOptions({ input });

export const mcpPaymentsPoliciesQueryOptions = (
	input: ClientInput<typeof osApi.mcpPayments.listPolicies>,
) => osQuery.mcpPayments.listPolicies.queryOptions({ input });

export const mcpPaymentsAccountsQueryOptions = () =>
	osQuery.mcpPayments.listAccounts.queryOptions({ input: {} });

export const mcpPaymentsReservationsQueryOptions = () =>
	osQuery.mcpPayments.listReservations.queryOptions({ input: {} });

export const mcpPaymentsRegisterAccountMutationOptions = () =>
	osQuery.mcpPayments.registerAccount.mutationOptions();

export const mcpPaymentsReceiptQueryOptions = (id: string) =>
	osQuery.mcpPayments.getReceipt.queryOptions({ input: { id } });

/** Both writers settle in `osQueryKeys.mcpPaymentsPolicies()`. */
export const mcpPaymentsSetBudgetPolicyMutationOptions = (
	verificationBudget = false,
) => {
	const options = osQuery.mcpPayments.setBudgetPolicy.mutationOptions();
	if (!verificationBudget) return options;
	return {
		...options,
		mutationFn: ({
			maxAmount,
			windowSeconds,
			mode,
		}: ClientInput<typeof osApi.mcpPayments.setBudgetPolicy>) =>
			osApi.mcpPayments.setVerificationBudget({
				maxAmount,
				windowSeconds,
				mode,
			}),
	};
};

export const mcpPaymentsDisablePolicyMutationOptions = (
	verificationBudget = false,
) =>
	(verificationBudget
		? osQuery.mcpPayments.disableVerificationBudget
		: osQuery.mcpPayments.disablePolicy
	).mutationOptions();

/** The most specific active budget for one app, tool and optional agent. */
export const mcpPaymentsEffectivePolicyQueryOptions = (
	input: ClientInput<typeof osApi.mcpPayments.getEffectivePolicy>,
) => osQuery.mcpPayments.getEffectivePolicy.queryOptions({ input });

export const mcpPaymentsRequestBudgetOverrideMutationOptions = () =>
	osQuery.mcpPayments.requestBudgetOverride.mutationOptions();
