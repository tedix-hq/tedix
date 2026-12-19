/** Billing account provisioning and Stripe customer writes. */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, isNull, or, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	type BillingAccount,
	type BillingAccountStatus,
	billingAccounts as schemaBillingAccounts,
} from "../../schema/billing";

/**
 * Persist the customer created by a one-time Stripe Checkout without changing
 * subscription mode or plan. A concurrent or cross-environment provider
 * identity wins; this helper never overwrites it.
 */
export async function linkBillingAccountStripeCustomerIfUnbound(
	db: DbClient,
	input: {
		organizationId: string;
		stripeCustomerId: string;
		stripeEnvironment: "test" | "live";
		now: string;
	},
): Promise<boolean> {
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	const [account] = await db
		.update(billingAccounts)
		.set({
			stripeCustomerId: input.stripeCustomerId,
			stripeEnvironment: input.stripeEnvironment,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingAccounts.organizationId, input.organizationId),
				or(
					isNull(billingAccounts.stripeEnvironment),
					eq(billingAccounts.stripeEnvironment, input.stripeEnvironment),
				),
				or(
					isNull(billingAccounts.stripeCustomerId),
					eq(billingAccounts.stripeCustomerId, input.stripeCustomerId),
				),
			),
		)
		.returning({ organizationId: billingAccounts.organizationId });
	return Boolean(account);
}

type ProvisionBillingAccountValues = {
	organizationId: string;
	planVersionId: string;
	status: BillingAccountStatus;
	billingMode: BillingAccount["billingMode"];
	stripeEnvironment?: "test" | "live" | null;
	stripeCustomerId?: string | null;
	stripeSubscriptionId?: string | null;
	stripeCancelAtPeriodEnd?: boolean | null;
	periodStart: string;
	periodEnd: string;
	now: string;
	metadata?: Record<string, JsonValue>;
};

function billingAccountUpdateValues(
	billingAccounts: typeof schemaBillingAccounts,
	input: ProvisionBillingAccountValues,
) {
	return {
		planVersionId: input.planVersionId,
		status: input.status,
		billingMode: input.billingMode,
		stripeEnvironment: input.stripeEnvironment ?? null,
		...(input.stripeCustomerId !== undefined && {
			stripeCustomerId: input.stripeCustomerId,
		}),
		...(input.stripeSubscriptionId !== undefined && {
			stripeSubscriptionId: input.stripeSubscriptionId,
		}),
		...(input.stripeCancelAtPeriodEnd !== undefined && {
			stripeCancelAtPeriodEnd: input.stripeCancelAtPeriodEnd,
		}),
		periodStart: input.periodStart,
		periodEnd: input.periodEnd,
		entitlementVersion: sql`${billingAccounts.entitlementVersion} + 1`,
		metadata: input.metadata ?? {},
		updatedAt: input.now,
	};
}

/**
 * Build the billing-account upsert as an unexecuted statement.
 *
 * D1 rejects `BEGIN TRANSACTION`/`SAVEPOINT` outright (Cloudflare error 7500),
 * so `db.transaction()` — which Drizzle's D1 driver implements by emitting a
 * literal `begin` — throws against a real database even though it passes under
 * Miniflare's in-memory SQLite. `db.batch()` is the only atomic multi-write
 * primitive on D1, and it needs statements it can execute itself. Callers that
 * must write a billing account atomically alongside other rows compose this
 * builder into their batch.
 */
export function buildProvisionBillingAccountStatement(
	db: DbClient,
	input: ProvisionBillingAccountValues,
) {
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	return db
		.insert(billingAccounts)
		.values({
			organizationId: input.organizationId,
			planVersionId: input.planVersionId,
			status: input.status,
			billingMode: input.billingMode,
			stripeEnvironment: input.stripeEnvironment ?? null,
			stripeCustomerId: input.stripeCustomerId ?? null,
			stripeSubscriptionId: input.stripeSubscriptionId ?? null,
			stripeCancelAtPeriodEnd: input.stripeCancelAtPeriodEnd ?? null,
			periodStart: input.periodStart,
			periodEnd: input.periodEnd,
			metadata: input.metadata ?? {},
			createdAt: input.now,
			updatedAt: input.now,
		})
		.onConflictDoUpdate({
			target: billingAccounts.organizationId,
			set: billingAccountUpdateValues(billingAccounts, input),
		})
		.returning();
}

export function buildUpdateStripeBillingAccountStatement(
	db: DbClient,
	input: ProvisionBillingAccountValues & {
		stripeWebhookCustomerKey: string;
		stripeWebhookEventCreatedAt: number;
	},
	guard: SQL,
) {
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	return db
		.update(billingAccounts)
		.set({
			...billingAccountUpdateValues(billingAccounts, input),
			stripeWebhookCustomerKey: input.stripeWebhookCustomerKey,
			stripeWebhookEventCreatedAt: input.stripeWebhookEventCreatedAt,
		})
		.where(
			and(eq(billingAccounts.organizationId, input.organizationId), guard),
		);
}

/** Upgrade only the unmodified starter trial created by automatic onboarding. */
export async function activateProviderCustomerBilling(
	db: DbClient,
	input: {
		organizationId: string;
		entitlementVersion: number;
		planVersionId: string;
		metadata: Record<string, JsonValue>;
		now: string;
	},
): Promise<void> {
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	await db
		.update(billingAccounts)
		.set({
			planVersionId: input.planVersionId,
			status: "active",
			billingMode: "internal",
			entitlementVersion: input.entitlementVersion + 1,
			metadata: input.metadata,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingAccounts.organizationId, input.organizationId),
				eq(billingAccounts.entitlementVersion, input.entitlementVersion),
				eq(billingAccounts.status, "trial"),
				eq(billingAccounts.billingMode, "trial"),
				isNull(billingAccounts.stripeSubscriptionId),
			),
		);
}
