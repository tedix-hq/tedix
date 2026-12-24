import { readAuditEventById } from "../audit-delivery/read";
import { coreAuditWriteTable } from "../audit-delivery/tables";
import { and, eq, exists, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	billingAccounts,
	billingUsageReservations,
	organizations,
} from "../../schema-pg/core";

import {
	DEFAULT_ORGANIZATION_FEATURES_BY_PLAN,
	type OrganizationFeaturePlanKey,
} from "../../schema/organizations";
import { getOrganizationById } from "../organizations/records";
import { BillingConflictError } from "./credit-top-ups";
import { getBillingEntitlement } from "./entitlements";
import { requireActiveBillingPlan } from "./plans";

export async function assignInternalPlan(
	db: DbClient,
	input: {
		organizationId: string;
		planKey: OrganizationFeaturePlanKey;
		idempotencyKey: string;
		reason: string;
	},
	actor: { id: string; type: string },
	now: string,
) {
	const auditId = `internal-plan:${input.organizationId}:${input.idempotencyKey}`;
	const request = JSON.stringify(input);
	const auditEvents = coreAuditWriteTable(db);

	const receipt = await readAuditEventById(db, input.organizationId, auditId);
	if (receipt) {
		if (receipt.metadata?.request !== request)
			throw new BillingConflictError(
				"Plan assignment key reused with different input",
			);
		return { alreadyAssigned: true };
	}
	const organization = await getOrganizationById(db, input.organizationId);
	if (!organization) throw new BillingConflictError("Organization not found");
	const current = await getBillingEntitlement(db, input.organizationId);
	if (
		current &&
		(current.account.stripeCustomerId ||
			current.account.stripeSubscriptionId ||
			!["trial", "internal"].includes(current.account.billingMode))
	) {
		throw new BillingConflictError(
			"Internal assignment refuses externally billed accounts",
		);
	}
	const plan = await requireActiveBillingPlan(db, input.planKey, now);
	const end = new Date(now);
	end.setUTCMonth(end.getUTCMonth() + 1);
	const metadata = {
		...current?.account.metadata,
		internalPlanAssignment: {
			key: input.idempotencyKey,
			request,
			actor,
			reason: input.reason,
			assignedAt: now,
		},
	};
	const noReservations = sql`NOT EXISTS (SELECT 1 FROM ${billingUsageReservations} WHERE ${billingUsageReservations.organizationId} = ${input.organizationId} AND ${billingUsageReservations.status} = 'reserved' AND ${billingUsageReservations.expiresAt} > ${now})`;
	const accountFence = and(
		eq(
			billingAccounts.entitlementVersion,
			current?.account.entitlementVersion ?? 0,
		),
		isNull(billingAccounts.stripeCustomerId),
		isNull(billingAccounts.stripeSubscriptionId),
		noReservations,
	);
	const assignedAccount = and(
		eq(billingAccounts.organizationId, input.organizationId),
		sql`(${billingAccounts.metadata} #>> '{internalPlanAssignment,request}') = ${request}`,
		eq(
			billingAccounts.entitlementVersion,
			(current?.account.entitlementVersion ?? 0) + 1,
		),
	);
	const assigned = exists(
		db
			.select({ one: sql`1` })
			.from(billingAccounts)
			.where(assignedAccount),
	);
	// Each dependent write shares the successful account CAS in the same atomic batch.

	const defaults = DEFAULT_ORGANIZATION_FEATURES_BY_PLAN[input.planKey];
	await db.batch([
		db
			.insert(billingAccounts)
			.values({
				organizationId: input.organizationId,
				planVersionId: plan.id,
				status: "active",
				billingMode: "internal",
				periodStart: now,
				periodEnd: end.toISOString(),
				metadata,
				createdAt: now,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: billingAccounts.organizationId,
				set: {
					planVersionId: plan.id,
					status: "active",
					billingMode: "internal",
					periodStart: now,
					periodEnd: end.toISOString(),
					hardSpendLimitMicros: null,
					overageEnabled: false,
					entitlementVersion: (current?.account.entitlementVersion ?? 0) + 1,
					metadata,
					updatedAt: now,
				},
				setWhere: accountFence,
			}),
		db
			.update(organizations)
			.set({
				features: sql`(${sql.param(defaults, organizations.features)}::jsonb || CASE WHEN jsonb_typeof(${organizations.features} -> 'os') = 'boolean' THEN jsonb_build_object('os', ${organizations.features} -> 'os') ELSE '{}'::jsonb END)`,
				updatedAt: now,
			})
			.where(and(eq(organizations.id, input.organizationId), assigned)),
		db
			.insert(auditEvents)
			.select(
				// billing_accounts is keyed by organization: at most one row, only once assigned.
				db
					.select({
						id: sql<string>`${auditId}`.as("id"),
						organizationId: sql<string>`${input.organizationId}`.as(
							"organization_id",
						),
						actorId: sql<string>`${actor.id}`.as("actor_id"),
						actorType: sql<string>`${actor.type}`.as("actor_type"),
						action: sql<string>`'billing.internal_plan_assigned'`.as("action"),
						resourceType: sql<string>`'billing_account'`.as("resource_type"),
						resourceId: sql<string>`${input.organizationId}`.as("resource_id"),
						metadata:
							sql`${sql.param({ request, planVersionId: plan.id, previousPlanVersionId: current?.plan.id ?? null, actor, reason: input.reason }, auditEvents.metadata)}::jsonb`.as(
								"metadata",
							),
						ipAddress: sql<null>`NULL`.as("ip_address"),
						userAgent: sql<null>`NULL`.as("user_agent"),
						timestamp: sql<Date>`date_trunc('second', ${now}::timestamptz)`.as(
							"timestamp",
						),
					})
					.from(billingAccounts)
					.where(assignedAccount),
			)
			.onConflictDoNothing(),
	]);
	const saved = await readAuditEventById(db, input.organizationId, auditId);
	if (!saved)
		throw new BillingConflictError(
			"Billing entitlement changed or has in-flight reservations; re-read before assignment",
		);
	if (saved.metadata?.request !== request)
		throw new BillingConflictError(
			"Plan assignment key reused with different input",
		);
	return { alreadyAssigned: false };
}
