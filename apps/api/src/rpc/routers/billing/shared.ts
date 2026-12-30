/** Billing router helpers shared by the procedure modules in this folder. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { implement } from "@orpc/server";
import { billingContract } from "@tedix/api-contract/contracts/billing";
import type {
	WalletPendingCredits,
	WalletRefreshInput,
} from "@tedix/api-contract/schemas/billing-wallet";
import { CREDIT_VALUE_EUR_MICROS } from "@tedix/api-contract/utils/credit-pricing";
import { type BillingCredits } from "@tedix/api-contract/schemas/billing-credits";
import {
	BILLING_METER_NAMES,
	BILLING_METER_UNITS,
} from "@tedix/api-contract/utils/billing-meters";
import { getOrgMeterRollup } from "@tedix/db/queries/billing/meters";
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
import { listManagedExecutionWorkReferences } from "@tedix/db/queries/provider-executions";
import { type BaseContext } from "../../orpc";
import { boundWalletRpc } from "../../../lib/wallet-rpc";
import { requireManagedSettlement } from "./authority";

export const os = implement(billingContract).$context<BaseContext>();

/**
 * What the organization's wallet knows and the billing records do not show
 * yet. Read it after the pool: credits posted in between are then missing for
 * a moment instead of counted twice. Billing still opens without the wallet.
 */
export async function readPendingCredits(
	context: BaseContext,
	organizationId: string,
	snapshot: Pick<CreditPoolSnapshot, "periodStart" | "usageResetThroughMs">,
	includeEstimateDetails = false,
): Promise<WalletPendingCredits> {
	const none = {
		aiCredits: 0,
		toolRunCredits: 0,
		setAsideCredits: 0,
		replyCredits: null,
	};
	try {
		const pending = await boundWalletRpc(context.env)?.wallet(
			organizationId,
			"pending-credits",
			{
				organizationId,
				periodStart: snapshot.periodStart,
				...(snapshot.usageResetThroughMs != null && {
					usageResetThroughMs: snapshot.usageResetThroughMs,
				}),
				...(includeEstimateDetails && { includeEstimateDetails }),
			},
		);
		return (pending as WalletPendingCredits | undefined) ?? none;
	} catch (error) {
		console.error("[billing] pending credits read failed", {
			exception: error instanceof Error ? error.name : typeof error,
		});
		return none;
	}
}

async function pendingAiEstimates(
	context: BaseContext,
	organizationId: string,
	details: WalletPendingCredits["estimateDetails"],
): Promise<BillingCredits["pendingAiEstimates"]> {
	if (!details) return null;
	const references = await listManagedExecutionWorkReferences(
		context.db,
		organizationId,
		details.items.flatMap(({ idempotencyKey }) =>
			idempotencyKey ? [idempotencyKey] : [],
		),
	).catch((error: unknown) => {
		console.error("[billing] estimate Work references unavailable", {
			exception: error instanceof Error ? error.name : typeof error,
		});
		return [];
	});
	const byKey = new Map(references.map((row) => [row.idempotencyKey, row]));
	return {
		hasMore: details.hasMore,
		items: details.items.map(
			({ idempotencyKey, holdId, credits, reportedAt }) => {
				const receipt = idempotencyKey ? byKey.get(idempotencyKey) : undefined;
				return {
					credits,
					reportedAt: new Date(reportedAt).toISOString(),
					workItemId: receipt?.holdId === holdId ? receipt.workItemId : null,
				};
			},
		),
	};
}

/** Draw credits used but not posted yet as settlement will: plan, packs, then pay-as-you-go. */
export function withPendingUse(
	snapshot: Pick<
		CreditPoolSnapshot,
		"usedCredits" | "remainingIncludedCredits" | "topUpCredits" | "breakdown"
	> & { payAsYouGo: { spentMicros: number } },
	pending: Pick<WalletPendingCredits, "aiCredits" | "toolRunCredits">,
) {
	const used = pending.aiCredits + pending.toolRunCredits;
	const fromPlan = Math.min(used, snapshot.remainingIncludedCredits);
	const fromPacks = Math.min(used - fromPlan, snapshot.topUpCredits);
	return {
		usedCredits: snapshot.usedCredits + used,
		remainingIncludedCredits: snapshot.remainingIncludedCredits - fromPlan,
		topUpCredits: snapshot.topUpCredits - fromPacks,
		breakdown: {
			ai: snapshot.breakdown.ai + pending.aiCredits,
			toolRuns: snapshot.breakdown.toolRuns + pending.toolRunCredits,
			services: snapshot.breakdown.services,
		},
		spentMicros:
			snapshot.payAsYouGo.spentMicros +
			(used - fromPlan - fromPacks) * CREDIT_VALUE_EUR_MICROS,
	};
}

/** The credits section the billing pages show, from one pool snapshot. */
export async function readBillingCredits(
	context: BaseContext,
	organizationId: string,
	snapshot: CreditPoolSnapshot,
	includeEstimateDetails = false,
): Promise<BillingCredits> {
	const [
		notices,
		tediUsage,
		memberUsage,
		memberTopUps,
		tedis,
		members,
		entitlement,
		pending,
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
			// Everyone in one read: the default is the newest 100, and pages can
			// skip members who joined in the same second.
			limit: Number.MAX_SAFE_INTEGER,
		}),
		getBillingEntitlement(context.db, organizationId),
		readPendingCredits(
			context,
			organizationId,
			snapshot,
			includeEstimateDetails,
		),
	]);
	const { spentMicros, ...current } = withPendingUse(snapshot, pending);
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
		members.flatMap((member) =>
			member.descopeUserId
				? [[member.descopeUserId, member.name?.trim() || member.email] as const]
				: [],
		),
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
		...current,
		estimatedAiCredits: pending.estimatedAiCredits ?? 0,
		...(includeEstimateDetails && {
			pendingAiEstimates: await pendingAiEstimates(
				context,
				organizationId,
				pending.estimateDetails,
			),
		}),
		setAsideCredits: pending.setAsideCredits + snapshot.heldCredits,
		replyCredits: pending.replyCredits ?? null,
		meters: meterRollup.meters.map((meter) => ({
			id: meter.id,
			name: BILLING_METER_NAMES[meter.id],
			unit: BILLING_METER_UNITS[meter.id],
			included: meter.included,
			used: meter.used,
			// The meter ledger keeps settled charges after a credit reset.
			chargedCredits:
				meter.id === "tool_runs"
					? current.breakdown.toolRuns
					: meter.chargedCredits,
		})),
		notices,
		payAsYouGo: {
			enabled: snapshot.payAsYouGo.enabled,
			monthlyCapMicros: snapshot.payAsYouGo.monthlyCapMicros,
			spentMicros,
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
 * The wallet caches the pool for a minute; drop it after a billing change
 * so the next call sees the new limits.
 */
export async function refreshCreditWallet(
	context: BaseContext,
	organizationId: string,
	input: WalletRefreshInput = {},
): Promise<boolean> {
	const result = await boundWalletRpc(context.env)
		?.wallet(organizationId, "refresh", input)
		.catch((error: unknown) =>
			console.error("[billing] wallet refresh failed", {
				exception: error instanceof Error ? error.name : typeof error,
			}),
		);
	return (
		typeof result === "object" &&
		result !== null &&
		"refreshed" in result &&
		result.refreshed === true
	);
}
