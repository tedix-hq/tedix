import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	listCreditSubjectUsage,
	setCreditCaps,
} from "@tedix/db/queries/billing/credit-limits";
import { resetCreditSubjectUsage } from "@tedix/db/queries/billing/credit-usage-resets";
import { grantMemberCreditTopUp } from "@tedix/db/queries/billing/member-credit-top-ups";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { withAuthorization } from "../../orpc-authorization";
import { type BaseContext, withFleetAuthority } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import { requireOrganizationBillingAuthority } from "./authority";
import {
	os,
	readBillingCredits,
	refreshCreditWallet,
	requireCreditPool,
} from "./shared";

/** Whether `userId` is the sign-in subject the overview lists an active member under. */
async function isActiveMember(
	context: BaseContext,
	organizationId: string,
	userId: string,
): Promise<boolean> {
	const member = await getMemberByUserId(context.db, organizationId, userId);
	return member?.status === "active" && member.descopeUserId === userId;
}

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
		if (input.memberCaps?.length) {
			const known = await Promise.all(
				input.memberCaps.map((cap) =>
					isActiveMember(context, organizationId, cap.userId),
				),
			);
			const unknownMember = input.memberCaps.find((_, index) => !known[index]);
			if (unknownMember) {
				throw baseErrorConstructors.NOT_FOUND({
					message: `Member ${unknownMember.userId} is not part of this organization`,
				});
			}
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
		if (!(await refreshCreditWallet(context, organizationId)))
			throw baseErrorConstructors.SERVICE_UNAVAILABLE({
				message:
					"Credit limits were saved, but the wallet did not confirm the update. Save again to retry.",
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
		if (!(await isActiveMember(context, organizationId, input.userId))) {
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
		await refreshCreditWallet(context, organizationId);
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
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const subjectKind = input.subjectKind;
		const subjectKey = input.subjectKey;
		const actor = requireOrganizationBillingAuthority(context);
		const now = new Date().toISOString();
		const snapshot = await requireCreditPool(context, organizationId, now);
		const known =
			subjectKind === "tedi"
				? (await getTedisByOrganization(context.db, organizationId)).some(
						(tedi) => tedi.id === subjectKey,
					)
				: await isActiveMember(context, organizationId, subjectKey);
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
		await refreshCreditWallet(context, organizationId, {
			capReset: {
				periodStart: snapshot.periodStart,
				throughMs: Date.parse(now),
				subject: { kind: subjectKind, id: subjectKey },
			},
		});
		return readBillingCredits(
			context,
			organizationId,
			await requireCreditPool(context, organizationId, now),
		);
	});
