/** Organization credit budgets: caps, member top-ups, usage resets, pay-as-you-go and service credit controls. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { ResetCreditUsageInput } from "@tedix/api-contract/schemas/billing";
import {
	grantMemberCreditTopUp,
	listCreditSubjectUsage,
	resetCreditSubjectUsage,
	resetOrganizationCreditUsage,
	setCreditCaps,
} from "@tedix/db/queries/billing/credit-limits";
import { setPayAsYouGo } from "@tedix/db/queries/billing/credit-top-ups";
import {
	getBillingServiceCreditSnapshot,
	setBillingServiceCreditControls,
} from "@tedix/db/queries/billing-service-credits";
import { getMembersByOrganization } from "@tedix/db/queries/organization-members";
import { getTedisByOrganization } from "@tedix/db/queries/tedis";
import { withAuthorization } from "../../orpc-authorization";
import { type BaseContext, withFleetAuthority } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import { boundWalletRpc } from "../../../lib/wallet-rpc";
import {
	os,
	requireOrganizationBillingAuthority,
	requirePlatformBillingAuthority,
	readBillingCredits,
	requireCreditPool,
} from "./shared";

export const setCreditCapsContract = os.setCreditCaps
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const actor = requireOrganizationBillingAuthority(context);
		const tedis = new Set(
			(await getTedisByOrganization(context.db, organizationId)).map(
				(tedi) => tedi.id,
			),
		);
		const unknownTedi = (input.tediCaps ?? []).find(
			(cap) => !tedis.has(cap.tediId),
		);
		if (unknownTedi) {
			throw baseErrorConstructors.NOT_FOUND({
				message: `Tedi ${unknownTedi.tediId} is not part of this organization`,
			});
		}
		const now = new Date().toISOString();
		await setCreditCaps(context.db, {
			organizationId,
			caps: [
				...(input.tediCaps ?? []).map((cap) => ({
					subjectKind: "tedi" as const,
					subjectKey: cap.tediId,
					monthlyCapCredits: cap.monthlyCapCredits,
				})),
				...(input.memberCaps ?? []).map((cap) => ({
					subjectKind: "member" as const,
					subjectKey: cap.userId,
					monthlyCapCredits: cap.monthlyCapCredits,
				})),
			],
			defaultMemberCapCredits: input.defaultMemberCapCredits,
			updatedBy: actor,
			now,
		});
		return readBillingCredits(
			context,
			organizationId,
			await requireCreditPool(context, organizationId, now),
		);
	});

export const topUpMemberContract = os.topUpMember
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const actor = requireOrganizationBillingAuthority(context);
		const members = await getMembersByOrganization(context.db, organizationId, {
			status: "active",
		});
		if (!members.some((member) => member.descopeUserId === input.userId)) {
			throw baseErrorConstructors.NOT_FOUND({
				message: `Member ${input.userId} is not part of this organization`,
			});
		}
		const now = new Date().toISOString();
		const snapshot = await requireCreditPool(context, organizationId, now);
		await grantMemberCreditTopUp(context.db, {
			id: crypto.randomUUID(),
			organizationId,
			periodStart: snapshot.periodStart,
			userId: input.userId,
			credits: input.credits,
			grantedBy: actor,
			reason: input.reason ?? null,
			idempotencyKey: input.idempotencyKey,
			now,
		});
		return readBillingCredits(
			context,
			organizationId,
			await requireCreditPool(context, organizationId, now),
		);
	});

export const resetCreditUsageContract = os.resetCreditUsage
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		// A cap is the owner's limit on a tedi; a tedi never lifts its own.
		if (context.authType === "tedi") {
			throw baseErrorConstructors.FORBIDDEN({
				message: "A tedi cannot reset credit usage",
			});
		}
		if (input.subjectKind === "organization")
			return resetOrganizationUsage(context, input);
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const subjectKind = input.subjectKind;
		const subjectKey = input.subjectKey ?? "";
		const actor = requireOrganizationBillingAuthority(context);
		const now = new Date().toISOString();
		const snapshot = await requireCreditPool(context, organizationId, now);
		const known =
			subjectKind === "tedi"
				? (await getTedisByOrganization(context.db, organizationId)).some(
						(tedi) => tedi.id === subjectKey,
					)
				: (
						await getMembersByOrganization(context.db, organizationId, {
							status: "active",
						})
					).some((member) => member.descopeUserId === subjectKey);
		// A retired tedi or former member keeps its usage row this period.
		const hasUsage = (
			await listCreditSubjectUsage(context.db, {
				organizationId,
				periodStart: snapshot.periodStart,
				subjectKind,
			})
		).some((row) => row.subjectKey === subjectKey);
		if (!known && !hasUsage) {
			throw baseErrorConstructors.NOT_FOUND({
				message: `No ${subjectKind} ${subjectKey} in this organization`,
			});
		}
		const reset = await resetCreditSubjectUsage(context.db, {
			id: crypto.randomUUID(),
			organizationId,
			periodStart: snapshot.periodStart,
			subjectKind,
			subjectKey,
			reason: input.reason ?? null,
			actor: { id: actor, type: context.authType ?? "user" },
			now,
		});
		if (!reset) {
			throw baseErrorConstructors.CONFLICT({
				message: "The billing period changed; re-read usage and retry",
			});
		}
		return readBillingCredits(
			context,
			organizationId,
			await requireCreditPool(context, organizationId, now),
		);
	});

/**
 * Tedix platform admins only: an owner or admin who could reset the whole
 * organization would have unlimited free credits.
 */
async function resetOrganizationUsage(
	context: BaseContext,
	input: ResetCreditUsageInput,
) {
	const actor = requirePlatformBillingAuthority(context);
	const organizationId = input.organizationId ?? context.organizationId;
	if (!organizationId) {
		throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
	}
	const now = new Date().toISOString();
	const snapshot = await requireCreditPool(context, organizationId, now);
	const reset = await resetOrganizationCreditUsage(context.db, {
		id: crypto.randomUUID(),
		organizationId,
		periodStart: snapshot.periodStart,
		reason: input.reason ?? null,
		actor: { id: actor, type: context.authType ?? "user" },
		now,
	});
	if (!reset) {
		throw baseErrorConstructors.CONFLICT({
			message: "The billing period changed; re-read usage and retry",
		});
	}
	// The wallet caches the pool for a minute; without this the next call
	// could still be refused.
	await boundWalletRpc(context.env)
		?.wallet(organizationId, "refresh", {})
		.catch((error: unknown) =>
			console.error("[billing] wallet refresh after usage reset failed", {
				exception: error instanceof Error ? error.name : typeof error,
			}),
		);
	return readBillingCredits(
		context,
		organizationId,
		await requireCreditPool(context, organizationId, now),
	);
}

export const setPayAsYouGoContract = os.setPayAsYouGo
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		requireOrganizationBillingAuthority(context);
		const now = new Date().toISOString();
		const before = await requireCreditPool(context, organizationId, now);
		if (input.enabled && !before.payAsYouGo.allowed) {
			throw baseErrorConstructors.BAD_REQUEST({
				message: `The ${before.planName} plan does not offer pay-as-you-go`,
			});
		}
		await setPayAsYouGo(context.db, {
			organizationId,
			enabled: input.enabled,
			monthlyCapMicros: input.monthlyCapMicros,
			now,
		});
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
