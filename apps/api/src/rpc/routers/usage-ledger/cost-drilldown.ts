/** Cost drilldown view: totals and breakdowns for one usage window. */

import { getCreditPoolSnapshot } from "@tedix/db/queries/billing/credit-pool";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { AUTHZ } from "../../orpc-authorization";
import { createError, ErrorCodes } from "../../orpc";
import { mergeCostDrilldowns } from "./drilldown";
import { authedOs, requireBillingOrganization, usageWindow } from "./shared";
import { loadCostDrilldownParts } from "./sources";

export const getCostDrilldownProcedure = authedOs.getCostDrilldown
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
			sessionLimit,
		} = input;
		requireBillingOrganization(context, organizationId, "cost drilldown");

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
		const drilldownParts = await loadCostDrilldownParts(db, {
			organizationId,
			window,
			period,
			filters: { tediId, source, model, includeUnattributed },
			sessionLimit,
		});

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
			...drilldown,
		};
	});
