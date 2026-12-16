/** Usage ledger router helpers shared by the per-view procedure modules. */

import { implement } from "@orpc/server";
import { orgUsageContract } from "@tedix/api-contract/contracts/org-usage";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import { requireOrgId } from "../../org-scope";
import type { CostPeriod } from "./drilldown";

export const orgUsageOs = implement(orgUsageContract).$context<BaseContext>();
export const authedOs = orgUsageOs.use(withAuth);

const USAGE_PERIOD_DAYS = { "24h": 1, "7d": 7, "30d": 30 } as const;
export const BILLING_LEDGER_AGGREGATION_PAGE_SIZE = 5_000;

export function usageWindow(
	period: CostPeriod,
	requested?: { from: string; to: string },
) {
	if (requested) {
		return {
			days: Math.max(
				1,
				Math.ceil(
					(Date.parse(requested.to) - Date.parse(requested.from)) /
						(24 * 60 * 60 * 1000),
				),
			),
			from: requested.from,
			to: requested.to,
		};
	}
	const now = new Date();
	const days = USAGE_PERIOD_DAYS[period];
	const from = new Date(
		now.getTime() - days * 24 * 60 * 60 * 1000,
	).toISOString();
	return { days, from, to: now.toISOString() };
}

/** OS billing remains bound to the host-resolved organization, even for owners. */
export function requireBillingOrganization(
	context: BaseContext,
	requestedOrganizationId: string,
	detail: string,
) {
	const scopedOrganizationId = requireOrgId(context, detail);
	if (scopedOrganizationId !== requestedOrganizationId) {
		throw createError(ErrorCodes.FORBIDDEN, "Organization access denied");
	}
	return scopedOrganizationId;
}
