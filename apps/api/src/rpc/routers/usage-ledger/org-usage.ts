/**
 * Organization usage view: token usage across all tedis in an org, aligned
 * with Stripe pricing plan token limits.
 */

import { getCreditPoolSnapshot } from "@tedix/db/queries/billing/credit-pool";
import { getRuntimeEntitlement } from "@tedix/db/queries/runtime-entitlements";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { listOrgCallCostLedger } from "@tedix/db/queries/usage-ledger";
import { AUTHZ } from "../../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import {
	addCounters,
	rollupContribution,
	type UsageContribution,
} from "./counters";
import { normalizeLedgerRows } from "./normalize";
import { ledgerContribution } from "./org-usage-contributions";
import {
	foldUsageContributions,
	projectOrgUsageBreakdowns,
} from "./org-usage-fold";
import {
	authedOs,
	BILLING_LEDGER_AGGREGATION_PAGE_SIZE,
	requireBillingOrganization,
	usageWindow,
} from "./shared";
import { planUsageSources } from "./sources";

async function loadUsageContributions(
	db: BaseContext["db"],
	organizationId: string,
	window: { from: string; to: string },
	now: Date,
): Promise<UsageContribution[]> {
	const { rollups, rawRanges } = await planUsageSources(
		db,
		organizationId,
		window,
		now,
	);
	const contributions = rollups.map(rollupContribution);
	const rawGrains = new Map<string, UsageContribution>();
	for (const range of rawRanges) {
		let cursor: { snapshotAt: string; id: string } | undefined;
		for (;;) {
			const rows = await listOrgCallCostLedger(db, {
				organizationId,
				from: range.from,
				to: range.to,
				limit: BILLING_LEDGER_AGGREGATION_PAGE_SIZE,
				cursor,
			});
			// Newest first, so the first row of a grain is its latest call.
			for (const row of normalizeLedgerRows(rows)) {
				const contribution = ledgerContribution(row);
				const key = JSON.stringify([
					contribution.day,
					contribution.tediId,
					contribution.sessionType,
					contribution.source,
					contribution.model,
					contribution.provider,
					contribution.providerResource,
					contribution.providerBaseUrl,
					contribution.deployment,
				]);
				const grain = rawGrains.get(key);
				if (grain) addCounters(grain, contribution);
				else rawGrains.set(key, contribution);
			}
			if (rows.length < BILLING_LEDGER_AGGREGATION_PAGE_SIZE) break;
			const last = rows.at(-1);
			if (!last) break;
			cursor = { snapshotAt: last.snapshotAt, id: last.id };
		}
	}
	contributions.push(...rawGrains.values());
	return contributions;
}

export const getOrgUsageProcedure = authedOs.getOrgUsage
	.use(AUTHZ.billingRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, period, window: requestedWindow } = input;
		requireBillingOrganization(context, organizationId, "billing usage");

		const org = await getOrganizationById(db, organizationId);
		if (!org) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		}

		const tedis = await getTedisByOrganization(db, organizationId);
		const now = new Date();
		const window = usageWindow(period, requestedWindow);
		const usage = foldUsageContributions(
			await loadUsageContributions(db, organizationId, window, now),
		);
		const breakdowns = projectOrgUsageBreakdowns(usage);

		// Financial usage remains billing-owned; runtime capacity comes from the
		// provider-neutral entitlement projection.
		const billing = await getCreditPoolSnapshot(db, {
			organizationId,
			now: now.toISOString(),
		});
		if (!billing) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Billing account is not configured",
			);
		}
		const includedCreditsPerMonth = billing.includedCredits;
		const maxTedis =
			(await getRuntimeEntitlement(db, organizationId))?.limits.maxTedis ?? 1;
		const usagePct =
			includedCreditsPerMonth > 0
				? billing.usedCredits / includedCreditsPerMonth
				: null;

		return {
			organization: {
				id: org.id,
				name: org.name,
				tier: billing.planKey,
				status: billing.status,
			},
			period,
			window: { from: window.from, to: window.to },
			totals: breakdowns.totals,
			planLimits: {
				includedCreditsPerMonth,
				currentMonthCredits: billing.usedCredits,
				usagePct,
				maxTedis,
				currentTedis: tedis.length,
			},
			daily: breakdowns.daily,
			tediBreakdown: breakdowns.tediBreakdown,
			modelBreakdown: breakdowns.modelBreakdown,
			sourceBreakdown: breakdowns.sourceBreakdown,
		};
	});
