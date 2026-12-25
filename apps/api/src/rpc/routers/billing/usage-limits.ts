/** The plan limits on Usage > Limits, without the usage history around them. */

import { getCreditPoolSnapshot } from "@tedix/db/queries/billing/credit-pool";
import { listDispatcherHealthReports } from "@tedix/db/queries/work-items/dispatcher-health-reports";
import { resolveBillingSettlementMode } from "../../../lib/billing-settlement-mode";
import { latestPlanReadings, usageLimitPlans } from "../../../lib/plan-limits";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { readOrganizationProviders } from "../../../services/organization-runner-pricing";
import { readProviderCreditUsage } from "../../../services/provider-credit-usage";
import { requireOrgId } from "../../org-scope";
import { withFleetAuthority } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { withAuth } from "../../orpc-forwarded-identity";
import { os } from "./shared";

/** Spend since a provider's last balance is estimated; slower reads are left out. */
const PROVIDER_SPEND_BUDGET_MS = 4_000;

export const getUsageLimitsContract = os.getUsageLimits
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:read", "billing:read"))
	.handler(async ({ context }) => {
		const organizationId = requireOrgId(context);
		const now = Date.now();
		const checkedAt = new Date(now).toISOString();
		const [reports, pool, providerCredits] = await Promise.all([
			listDispatcherHealthReports(context.db, organizationId),
			resolveBillingSettlementMode(context.env) === "managed"
				? getCreditPoolSnapshot(context.db, { organizationId, now: checkedAt })
				: null,
			readOrganizationProviders(context, organizationId)
				.then((providers) =>
					readProviderCreditUsage(
						context,
						organizationId,
						providers,
						now,
						PROVIDER_SPEND_BUDGET_MS,
					),
				)
				.catch((error: unknown) => {
					console.warn(
						"Usage limits provider credits unavailable",
						safeExceptionTopology(error),
					);
					return null;
				}),
		]);
		return {
			checkedAt,
			plans: usageLimitPlans(latestPlanReadings(reports, pool, now)),
			providerCredits,
		};
	});
