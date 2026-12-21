/** Billing ledger view: window totals plus the newest ledger rows. */

import { previousUtcDay } from "@tedix/db/queries/billing/cost-rollups";
import { getCreditPoolSnapshot } from "@tedix/db/queries/billing/credit-pool";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { listOrgCallCostLedger } from "@tedix/db/queries/usage-ledger";
import { AUTHZ } from "../../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { mergeCostDrilldowns } from "./drilldown";
import { normalizeLedgerRows } from "./normalize";
import { authedOs, requireBillingOrganization, usageWindow } from "./shared";
import { type CostDrilldownFilters, loadCostDrilldownParts } from "./sources";

/**
 * The newest `limit` ledger rows in the window. The window's last day is read
 * first, so a busy organization's listing never sorts the whole window; older
 * days are read only when that day has too few rows.
 */
async function listNewestLedgerRows(
	db: BaseContext["db"],
	params: {
		organizationId: string;
		window: { from: string; to: string };
		filters: CostDrilldownFilters;
		limit: number;
	},
) {
	const { organizationId, window, filters, limit } = params;
	const lastDay = window.to.slice(0, 10);
	const read = (from: string, to: string, count: number) =>
		listOrgCallCostLedger(db, {
			organizationId,
			from,
			to,
			...filters,
			limit: count,
		});
	if (lastDay <= window.from) return read(window.from, window.to, limit);
	const newest = await read(lastDay, window.to, limit);
	if (newest.length >= limit) return newest;
	// The last instant of a day as a stored ISO timestamp; "~" sorts before
	// digits under non-C collations, so it cannot close a day in Postgres.
	const older = await read(
		window.from,
		`${previousUtcDay(lastDay)}T23:59:59.999Z`,
		limit - newest.length,
	);
	return [...newest, ...older];
}

export const getBillingLedgerProcedure = authedOs.getBillingLedger
	.use(AUTHZ.billingRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const {
			organizationId,
			period,
			tediId,
			source,
			model,
			includeUnattributed,
			limit,
		} = input;
		requireBillingOrganization(context, organizationId, "billing ledger");

		const org = await getOrganizationById(db, organizationId);
		if (!org) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		}

		const billing = await getCreditPoolSnapshot(db, {
			organizationId,
			now: new Date().toISOString(),
		});
		if (!billing) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Billing account is not configured",
			);
		}

		const window = usageWindow(period);
		const filters = { tediId, source, model, includeUnattributed };
		// Totals fold closed days from rollups; only the newest `limit` rows are
		// read for the listing, so a 7- or 30-day window stays a bounded read.
		const [drilldownParts, ledgerRows] = await Promise.all([
			loadCostDrilldownParts(db, { organizationId, window, period, filters }),
			listNewestLedgerRows(db, { organizationId, window, filters, limit }),
		]);
		const rows = normalizeLedgerRows(ledgerRows);

		const drilldown = mergeCostDrilldowns({
			parts: drilldownParts,
			period,
			days: window.days,
		});

		return {
			organization: {
				id: org.id,
				name: org.name,
				tier: billing.planKey,
				status: billing.status,
			},
			period,
			window: {
				from: window.from,
				to: window.to,
			},
			totals: drilldown.totals,
			billing: drilldown.billing,
			dataQuality: drilldown.dataQuality,
			pagination: {
				limit,
				returnedRows: rows.length,
				totalRows: drilldown.dataQuality.rowCount,
				hasMore: drilldown.dataQuality.rowCount > rows.length,
			},
			rows,
		};
	});
