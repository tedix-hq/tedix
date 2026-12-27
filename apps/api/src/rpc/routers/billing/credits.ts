/** Platform credit authority: included credits, operator top-ups, internal plans and billing periods. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { TOP_UP_VALID_MONTHS } from "@tedix/api-contract/utils/credit-pricing";
import { internalPlanEndsAt } from "@tedix/db/queries/billing/access-cutoff";
import {
	assignInternalPlan,
	endInternalPlan,
} from "@tedix/db/queries/billing/internal-plan";
import { getOrganizationFeatures } from "@tedix/db/queries/organizations/features";
import {
	getRuntimeEntitlement,
	runtimeEntitlementIsActive,
} from "@tedix/db/queries/runtime-entitlements";
import {
	BillingAccountNotFoundError,
	BillingConflictError,
	grantTopUpCredits,
	setAccountCredits,
} from "@tedix/db/queries/billing/credit-top-ups";
import {
	BillingPeriodRejectedError,
	correctBillingAccountPeriod,
} from "@tedix/db/queries/billing/billing-periods";
import { getBillingEntitlement } from "@tedix/db/queries/billing/entitlements";
import { resolveBillingSettlementMode } from "../../../lib/billing-settlement-mode";
import { AUTHZ } from "../../orpc-authorization";
import { withFleetAuthority } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import {
	requireManagedSettlement,
	requirePlatformBillingAuthority,
} from "./authority";
import { os, requireCreditPool } from "./shared";

export const setAccountCreditsContract = os.setAccountCredits
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const actor = requirePlatformBillingAuthority(context);
		const now = new Date().toISOString();
		let result: Awaited<ReturnType<typeof setAccountCredits>>;
		try {
			result = await setAccountCredits(context.db, {
				organizationId: input.organizationId,
				includedCreditsOverride: input.includedCreditsOverride,
				reason: input.reason,
				actor: { id: actor, type: context.authType ?? "user" },
				now,
			});
		} catch (error) {
			if (error instanceof BillingConflictError)
				throw baseErrorConstructors.CONFLICT({ message: error.message });
			throw error;
		}
		if (!result) {
			throw baseErrorConstructors.NOT_FOUND({
				message: "Billing account is not configured",
			});
		}
		const snapshot = await requireCreditPool(
			context,
			input.organizationId,
			now,
		);
		return {
			organizationId: input.organizationId,
			includedCredits: snapshot.includedCredits,
			includedCreditsOverride: snapshot.includedCreditsOverride,
			entitlementVersion: result.entitlementVersion,
		};
	});

export const grantTopUpCreditsContract = os.grantTopUpCredits
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const actor = requirePlatformBillingAuthority(context);
		const now = new Date();
		const expires = new Date(now);
		expires.setUTCMonth(expires.getUTCMonth() + TOP_UP_VALID_MONTHS);
		let topUp: Awaited<ReturnType<typeof grantTopUpCredits>>;
		try {
			topUp = await grantTopUpCredits(context.db, {
				id: crypto.randomUUID(),
				organizationId: input.organizationId,
				credits: input.credits,
				sourceType: "operator_grant",
				sourceRef: actor,
				idempotencyKey: `operator-top-up:${input.organizationId}:${input.idempotencyKey}`,
				expiresAt: expires.toISOString(),
				metadata: { actor, reason: input.reason },
				now: now.toISOString(),
			});
		} catch (error) {
			if (error instanceof BillingAccountNotFoundError)
				throw baseErrorConstructors.NOT_FOUND({ message: error.message });
			if (error instanceof BillingConflictError)
				throw baseErrorConstructors.CONFLICT({ message: error.message });
			throw error;
		}
		return {
			topUpId: topUp.id,
			credits: topUp.credits,
			expiresAt: topUp.expiresAt,
		};
	});

export const assignInternalPlanContract = os.assignInternalPlan
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const actor = requirePlatformBillingAuthority(context);
		const now = new Date().toISOString();
		if (input.endsAt) {
			// Only the managed billing tick puts the previous plan back.
			requireManagedSettlement(context);
			if (Date.parse(input.endsAt) <= Date.parse(now))
				throw baseErrorConstructors.BAD_REQUEST({
					message: "The end date must be in the future",
				});
		}
		let assignment: { alreadyAssigned: boolean };
		try {
			assignment = await assignInternalPlan(
				context.db,
				input,
				{ id: actor, type: context.authType ?? "user" },
				now,
			);
		} catch (error) {
			if (error instanceof BillingConflictError)
				throw baseErrorConstructors.CONFLICT({ message: error.message });
			throw error;
		}
		const entitlement = await getBillingEntitlement(
			context.db,
			input.organizationId,
		);
		const runtime = await getRuntimeEntitlement(
			context.db,
			input.organizationId,
		);
		const features = await getOrganizationFeatures(
			context.db,
			input.organizationId,
		);
		if (
			!entitlement ||
			!runtime ||
			!features ||
			entitlement.account.billingMode !== "internal"
		) {
			throw baseErrorConstructors.CONFLICT({
				message:
					"Internal plan assignment was superseded; read current entitlement",
			});
		}
		return {
			organizationId: input.organizationId,
			planVersionId: entitlement.plan.id,
			billingMode: "internal" as const,
			...assignment,
			endsAt: internalPlanEndsAt(entitlement.account),
			features,
			runtime,
			active: runtimeEntitlementIsActive(runtime, Date.parse(now)),
			settlementMode: resolveBillingSettlementMode(context.env),
			allowOverage: entitlement.plan.allowOverage,
		};
	});

export const endInternalPlanContract = os.endInternalPlan
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const actor = requirePlatformBillingAuthority(context);
		const now = new Date().toISOString();
		let end: Awaited<ReturnType<typeof endInternalPlan>>;
		try {
			end = await endInternalPlan(
				context.db,
				input,
				{ id: actor, type: context.authType ?? "user" },
				now,
			);
		} catch (error) {
			if (error instanceof BillingConflictError)
				throw baseErrorConstructors.CONFLICT({ message: error.message });
			throw error;
		}
		const [entitlement, runtime, features] = await Promise.all([
			getBillingEntitlement(context.db, input.organizationId),
			getRuntimeEntitlement(context.db, input.organizationId),
			getOrganizationFeatures(context.db, input.organizationId),
		]);
		if (!entitlement || !runtime || !features) {
			throw baseErrorConstructors.NOT_FOUND({
				message: "Billing account is not configured",
			});
		}
		return {
			organizationId: input.organizationId,
			...end,
			planKey: entitlement.plan.planKey,
			planVersionId: entitlement.plan.id,
			billingMode: entitlement.account.billingMode,
			features,
			runtime,
			active: runtimeEntitlementIsActive(runtime, Date.parse(now)),
		};
	});

export const correctBillingPeriodContract = os.correctBillingPeriod
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const actor = requirePlatformBillingAuthority(context);
		if (Date.parse(input.periodEnd) <= Date.parse(input.periodStart)) {
			throw baseErrorConstructors.BAD_REQUEST({
				message: "Billing period must end after it starts",
			});
		}
		let account: Awaited<ReturnType<typeof correctBillingAccountPeriod>>;
		try {
			account = await correctBillingAccountPeriod(context.db, {
				organizationId: input.organizationId,
				periodStart: input.periodStart,
				periodEnd: input.periodEnd,
				now: new Date().toISOString(),
				reason: `${input.reason} (by ${actor})`,
			});
		} catch (error) {
			if (error instanceof BillingPeriodRejectedError)
				throw baseErrorConstructors.BAD_REQUEST({ message: error.message });
			if (error instanceof BillingConflictError)
				throw baseErrorConstructors.CONFLICT({ message: error.message });
			throw error;
		}
		if (!account) {
			throw baseErrorConstructors.NOT_FOUND({
				message: "Billing account is not configured",
			});
		}
		return {
			organizationId: account.organizationId,
			periodStart: account.periodStart,
			periodEnd: account.periodEnd,
			entitlementVersion: account.entitlementVersion,
		};
	});
