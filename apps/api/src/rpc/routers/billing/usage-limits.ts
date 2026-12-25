/** The plan limits on Usage > Limits, without the usage history around them. */

import { getCreditPoolSnapshot } from "@tedix/db/queries/billing/credit-pool";
import {
	getMemberByCanonicalUserId,
	getMemberByUserId,
} from "@tedix/db/queries/member-reads";
import { listDispatcherHealthReports } from "@tedix/db/queries/work-items/dispatcher-health-reports";
import { resolveBillingSettlementMode } from "../../../lib/billing-settlement-mode";
import { latestPlanReadings, usageLimitPlans } from "../../../lib/plan-limits";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { readOrganizationProviders } from "../../../services/organization-runner-pricing";
import { readProviderCreditUsage } from "../../../services/provider-credit-usage";
import { requireOrgId } from "../../org-scope";
import { createError, ErrorCodes, withFleetAuthority } from "../../orpc";
import type { BaseContext } from "../../context";
import { readMemberOverrides } from "../../descope-rbac-role";
import {
	userHoldsPermission,
	withAuthorization,
} from "../../orpc-authorization";
import { withAuth } from "../../orpc-forwarded-identity";
import { os } from "./shared";

/** Spend since a provider's last balance is estimated; slower reads are left out. */
const PROVIDER_SPEND_BUDGET_MS = 4_000;

/**
 * The request's identity can come from a saved copy, so read the member again:
 * a person who just lost billing access gets no figures.
 */
async function requireCurrentBillingReader(
	context: BaseContext,
	organizationId: string,
): Promise<void> {
	const subject = context.authType === "user" ? context.user?.sub : undefined;
	const member = context.userId
		? await getMemberByCanonicalUserId(
				context.db,
				organizationId,
				context.userId,
			)
		: subject && (await getMemberByUserId(context.db, organizationId, subject));
	if (
		subject &&
		member &&
		member.status === "active" &&
		(member.kind ?? "human") === "human" &&
		userHoldsPermission(
			{
				...context,
				userRole: member.role,
				userPermissionOverrides: readMemberOverrides(member),
			},
			"billing:read",
		)
	)
		return;
	throw createError(
		ErrorCodes.FORBIDDEN,
		"Open /usage as an active member with billing access.",
	);
}

export const getUsageLimitsContract = os.getUsageLimits
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:read", "billing:read"))
	.handler(async ({ context }) => {
		const organizationId = requireOrgId(context);
		await requireCurrentBillingReader(context, organizationId);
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
