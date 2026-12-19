/** Billing router helpers shared by the procedure modules in this folder. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { implement } from "@orpc/server";
import { billingContract } from "@tedix/api-contract/contracts/billing";
import { type BillingCredits } from "@tedix/api-contract/schemas/billing-credits";
import {
	BILLING_METER_NAMES,
	BILLING_METER_UNITS,
} from "@tedix/api-contract/utils/billing-meters";
import { getOrgMeterRollup } from "@tedix/db/queries/billing/meters";
import { isPlatformPrincipal } from "@tedix/auth/types";
import {
	type CreditPoolSnapshot,
	getCreditPoolSnapshot,
} from "@tedix/db/queries/billing/credit-pool";
import {
	listCreditNotices,
	listCreditSubjectUsage,
} from "@tedix/db/queries/billing/credit-limits";
import { listMemberCreditTopUps } from "@tedix/db/queries/billing/member-credit-top-ups";
import { getBillingEntitlement } from "@tedix/db/queries/billing/entitlements";
import { getMembersByOrganization } from "@tedix/db/queries/member-memberships";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { resolveBillingSettlementMode } from "../../../lib/billing-settlement-mode";
import { type BaseContext } from "../../orpc";
import { boundWalletRpc } from "../../../lib/wallet-rpc";

export const os = implement(billingContract).$context<BaseContext>();

export function requireManagedSettlement(context: BaseContext): void {
	if (resolveBillingSettlementMode(context.env) !== "managed") {
		throw baseErrorConstructors.FORBIDDEN({
			message: "Managed billing settlement is not enabled",
		});
	}
}

/**
 * Platform billing authority mints spending power: it grants top-up credits,
 * sets an organization's included credits, corrects a billing period and
 * records provider reconciliation. `isPlatformPrincipal` answers true for a
 * TEDI token carrying `platform:admin` in `tediScopes`, which made a second
 * door into the one thing VISION.md says stays owner-held.
 *
 * A tedi is therefore never platform billing authority, whatever its scopes
 * say. Human, operator API key, M2M and service-binding principals are
 * unchanged; these authority procedures have no tedi-runtime caller.
 */
export function requirePlatformBillingAuthority(context: BaseContext): string {
	if (context.authType === "tedi") {
		throw baseErrorConstructors.FORBIDDEN({
			message:
				"Platform billing authority is never held by a tedi principal; credits stay owner-held",
		});
	}
	if (!isPlatformPrincipal(context)) {
		throw baseErrorConstructors.FORBIDDEN({
			message: "Platform billing authority is required",
		});
	}
	return (
		context.user?.sub ??
		context.apiKey?.id ??
		context.serviceAccount?.clientId ??
		context.tediId ??
		"platform-admin"
	);
}

/**
 * Caps, top-ups and pay-as-you-go are the owner's limits on spending, so a
 * tedi never holds this authority either, even with `platform:admin`.
 */
export function requireOrganizationBillingAuthority(
	context: BaseContext,
): string {
	if (context.authType === "tedi") {
		throw baseErrorConstructors.FORBIDDEN({
			message:
				"Organization billing authority is never held by a tedi principal",
		});
	}
	if (
		!isPlatformPrincipal(context) &&
		context.userRole !== "owner" &&
		context.userRole !== "admin"
	) {
		throw baseErrorConstructors.FORBIDDEN({
			message: "Organization owner or admin authority is required",
		});
	}
	return (
		context.user?.sub ??
		context.apiKey?.id ??
		context.serviceAccount?.clientId ??
		"organization-admin"
	);
}

/** The credits section the billing pages show, from one pool snapshot. */
export async function readBillingCredits(
	context: BaseContext,
	organizationId: string,
	snapshot: CreditPoolSnapshot,
): Promise<BillingCredits> {
	const [
		notices,
		tediUsage,
		memberUsage,
		memberTopUps,
		tedis,
		members,
		entitlement,
	] = await Promise.all([
		listCreditNotices(context.db, {
			organizationId,
			periodStart: snapshot.periodStart,
		}),
		listCreditSubjectUsage(context.db, {
			organizationId,
			periodStart: snapshot.periodStart,
			subjectKind: "tedi",
		}),
		listCreditSubjectUsage(context.db, {
			organizationId,
			periodStart: snapshot.periodStart,
			subjectKind: "member",
		}),
		listMemberCreditTopUps(context.db, {
			organizationId,
			periodStart: snapshot.periodStart,
		}),
		getTedisByOrganization(context.db, organizationId),
		getMembersByOrganization(context.db, organizationId, {
			status: "active",
		}),
		getBillingEntitlement(context.db, organizationId),
	]);
	const meterRollup = await getOrgMeterRollup(context.db, {
		organizationId,
		periodStart: snapshot.periodStart,
		periodEnd: snapshot.periodEnd,
		planMetadata: entitlement?.plan.metadata ?? null,
	});
	const tediRows = new Map(tediUsage.map((row) => [row.subjectKey, row]));
	const memberRows = new Map(memberUsage.map((row) => [row.subjectKey, row]));
	// Members are keyed by their sign-in subject, the identity every caller
	// carries when it starts a tool run or a service operation.
	const memberNames = new Map(
		members.map((member) => [
			member.descopeUserId,
			member.name?.trim() || member.email,
		]),
	);
	const memberTopUpRows = new Map<string, typeof memberTopUps>();
	for (const topUp of memberTopUps) {
		const list = memberTopUpRows.get(topUp.userId) ?? [];
		list.push(topUp);
		memberTopUpRows.set(topUp.userId, list);
	}
	return {
		periodStart: snapshot.periodStart,
		periodEnd: snapshot.periodEnd,
		includedCredits: snapshot.includedCredits,
		usedCredits: snapshot.usedCredits,
		remainingIncludedCredits: snapshot.remainingIncludedCredits,
		topUpCredits: snapshot.topUpCredits,
		breakdown: snapshot.breakdown,
		meters: meterRollup.meters.map((meter) => ({
			id: meter.id,
			name: BILLING_METER_NAMES[meter.id],
			unit: BILLING_METER_UNITS[meter.id],
			included: meter.included,
			used: meter.used,
			chargedCredits: meter.chargedCredits,
		})),
		notices,
		payAsYouGo: {
			enabled: snapshot.payAsYouGo.enabled,
			monthlyCapMicros: snapshot.payAsYouGo.monthlyCapMicros,
			spentMicros: snapshot.payAsYouGo.spentMicros,
		},
		tedis: [
			...tedis.map((tedi) => ({
				tediId: tedi.id,
				name: tedi.name,
				usedCredits: tediRows.get(tedi.id)?.usedCredits ?? 0,
				monthlyCapCredits: tediRows.get(tedi.id)?.monthlyCapCredits ?? null,
			})),
			// Usage of a tedi retired since stays visible under its id.
			...tediUsage
				.filter((row) => !tedis.some((tedi) => tedi.id === row.subjectKey))
				.map((row) => ({
					tediId: row.subjectKey,
					name: row.subjectKey,
					usedCredits: row.usedCredits,
					monthlyCapCredits: row.monthlyCapCredits,
				})),
		],
		defaultMemberCapCredits: snapshot.defaultMemberCapCredits,
		members: [
			...memberNames.keys(),
			...memberUsage
				.map((row) => row.subjectKey)
				.filter((key) => !memberNames.has(key)),
		].map((userId) => ({
			userId,
			name: memberNames.get(userId) ?? userId,
			usedCredits: memberRows.get(userId)?.usedCredits ?? 0,
			monthlyCapCredits:
				memberRows.get(userId)?.monthlyCapCredits ??
				snapshot.defaultMemberCapCredits,
			usesDefaultCap:
				memberRows.get(userId)?.usesDefaultCap ??
				snapshot.defaultMemberCapCredits !== null,
			topUpCredits: memberRows.get(userId)?.topUpCredits ?? 0,
			topUps: (memberTopUpRows.get(userId) ?? []).map((topUp) => ({
				credits: topUp.credits,
				grantedBy: topUp.grantedBy,
				reason: topUp.reason,
				createdAt: topUp.createdAt,
			})),
		})),
	};
}

export async function requireCreditPool(
	context: BaseContext,
	organizationId: string,
	now: string,
): Promise<CreditPoolSnapshot> {
	const snapshot = await getCreditPoolSnapshot(context.db, {
		organizationId,
		now,
	});
	if (!snapshot) {
		throw baseErrorConstructors.NOT_FOUND({
			message: "Billing account is not configured",
		});
	}
	return snapshot;
}

export function billingOrganization(context: BaseContext): string {
	requireManagedSettlement(context);
	if (!context.organizationId) {
		throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
	}
	return context.organizationId;
}

/**
 * The wallet caches the pool for a minute; after a usage reset, drop it so
 * the next call is not still refused.
 */
export async function refreshCreditWallet(
	context: BaseContext,
	organizationId: string,
): Promise<void> {
	await boundWalletRpc(context.env)
		?.wallet(organizationId, "refresh", {})
		.catch((error: unknown) =>
			console.error("[billing] wallet refresh after usage reset failed", {
				exception: error instanceof Error ? error.name : typeof error,
			}),
		);
}
