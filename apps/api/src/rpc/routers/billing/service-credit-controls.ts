import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { setPayAsYouGo } from "@tedix/db/queries/billing/credit-top-ups";
import { setBillingServiceCreditControls } from "@tedix/db/queries/billing-service-credits/controls";
import { getBillingServiceCreditSnapshot } from "@tedix/db/queries/billing-service-credits/snapshot";
import { withAuthorization } from "../../orpc-authorization";
import { withFleetAuthority } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import { requireOrganizationBillingAuthority } from "./authority";
import { os, readBillingCredits, requireCreditPool } from "./shared";

export const setPayAsYouGoContract = os.setPayAsYouGo
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const actor = requireOrganizationBillingAuthority(context);
		const now = new Date().toISOString();
		const before = await requireCreditPool(context, organizationId, now);
		if (input.enabled && !before.payAsYouGo.allowed) {
			throw baseErrorConstructors.BAD_REQUEST({
				message: `The ${before.planName} plan does not offer pay-as-you-go`,
			});
		}
		const applied = await setPayAsYouGo(context.db, {
			organizationId,
			enabled: input.enabled,
			monthlyCapMicros: input.monthlyCapMicros,
			actor: { id: actor, type: context.authType ?? "user" },
			now,
		});
		if (!applied) {
			throw baseErrorConstructors.CONFLICT({
				message:
					"The plan changed while saving. Check the current plan, then try again",
			});
		}
		return readBillingCredits(
			context,
			organizationId,
			await requireCreditPool(context, organizationId, now),
		);
	});

export const setServiceCreditControlsContract = os.setServiceCreditControls
	.use(withAuth)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Owner/admin billing authority is checked in the handler",
			},
			"billing:write",
		),
	)
	.handler(async ({ context, input }) => {
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const actor = requireOrganizationBillingAuthority(context);
		const now = new Date().toISOString();
		const entitlement = await getBillingServiceCreditSnapshot(
			context.db,
			organizationId,
			input.serviceKey,
			now,
		);
		if (!entitlement) {
			throw baseErrorConstructors.NOT_FOUND({
				message: "Service credit entitlement is not configured",
			});
		}
		await setBillingServiceCreditControls(context.db, {
			organizationId,
			serviceKey: input.serviceKey,
			enabled: input.enabled,
			monthlyCreditLimit: input.monthlyCreditLimit,
			perTediMonthlyLimit: input.perTediMonthlyLimit,
			monthlyProviderCostLimitMicros: input.monthlyProviderCostLimitMicros,
			updatedBy: actor,
			now,
		});
		const snapshot = await getBillingServiceCreditSnapshot(
			context.db,
			organizationId,
			input.serviceKey,
			now,
		);
		if (!snapshot) {
			throw baseErrorConstructors.NOT_FOUND({
				message: "Service credit entitlement is not configured",
			});
		}
		return { snapshot };
	});
