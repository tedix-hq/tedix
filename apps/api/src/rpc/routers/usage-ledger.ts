/**
 * Organization Usage Router
 * Wires the usage ledger views: organization totals, cost drilldown and the
 * billing ledger listing.
 */

import { getBillingLedgerProcedure } from "./usage-ledger/billing-ledger";
import { getCostDrilldownProcedure } from "./usage-ledger/cost-drilldown";
import { getOrgUsageProcedure } from "./usage-ledger/org-usage";
import { orgUsageOs } from "./usage-ledger/shared";

export const orgUsageContractRouter = orgUsageOs.router({
	getOrgUsage: getOrgUsageProcedure,
	getCostDrilldown: getCostDrilldownProcedure,
	getBillingLedger: getBillingLedgerProcedure,
});
