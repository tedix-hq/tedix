/**
 * Plans platform billing assigns without a charge: for good, or until a date.
 *
 * A plan assigned until a date records the state it replaces on the account.
 * Spending stops at that date (see `access-cutoff.ts`), and the billing tick or
 * an operator's early end puts the recorded state back. A Stripe subscription
 * replaces the account metadata, so nothing is left to put back over it.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { readAuditEventById } from "../audit-delivery/read";
import { coreAuditWriteTable } from "../audit-delivery/tables";
import { and, eq, exists, isNull, lte, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { organizations } from "../../schema-pg/tables/access";
import {
	billingAccounts,
	billingUsageReservations,
} from "../../schema-pg/tables/billing";

import type { BillingAccount } from "../../schema/billing";
import {
	DEFAULT_ORGANIZATION_FEATURES_BY_PLAN,
	type OrganizationFeaturePlanKey,
	type OrganizationFeatures,
} from "../../schema/organizations";
import { getOrganizationById } from "../organizations/records";
import { internalPlanEndsAt, internalPlanEndsAtSql } from "./access-cutoff";
import { BillingConflictError } from "./credit-top-ups";
import { getBillingEntitlement } from "./entitlements";
import { requireActiveBillingPlan } from "./plans";

type Actor = { id: string; type: string };

/** What a plan assigned until a date replaces, and what its end puts back. */
type PreviousBillingState = Pick<
	BillingAccount,
	| "planVersionId"
	| "status"
	| "billingMode"
	| "periodStart"
	| "periodEnd"
	| "overageEnabled"
	| "hardSpendLimitMicros"
	| "includedCreditsOverride"
> & {
	features: Partial<OrganizationFeatures>;
	internalPlanAssignment: JsonValue;
};

/** The plan assigned until a date an account is on, or null. */
function timedAssignment(account: BillingAccount) {
	const endsAt = internalPlanEndsAt(account);
	if (!endsAt) return null;
	// Written only by `assignInternalPlan`, together with `endsAt`.
	const { key, previous } = account.metadata
		.internalPlanAssignment as unknown as {
		key: string;
		previous: PreviousBillingState;
	};
	return { key, endsAt, previous };
}

const noLiveReservations = (organizationId: string, now: string) =>
	sql`NOT EXISTS (SELECT 1 FROM ${billingUsageReservations} WHERE ${billingUsageReservations.organizationId} = ${organizationId} AND ${billingUsageReservations.status} = 'reserved' AND ${billingUsageReservations.expiresAt} > ${now})`;

/** Write `features`, keeping OS provisioning: it is a lifecycle setting, not a plan's. */
function buildSetFeaturesStatement(
	db: DbClient,
	organizationId: string,
	features: Partial<OrganizationFeatures>,
	now: string,
	guard: SQL,
) {
	return db
		.update(organizations)
		.set({
			features: sql`(${sql.param(features, organizations.features)}::jsonb || CASE WHEN jsonb_typeof(${organizations.features} -> 'os') = 'boolean' THEN jsonb_build_object('os', ${organizations.features} -> 'os') ELSE '{}'::jsonb END)`,
			updatedAt: now,
		})
		.where(and(eq(organizations.id, organizationId), guard));
}

/** One audit row, written only when `written` matches the changed account. */
function buildAuditStatement(
	db: DbClient,
	event: {
		id: string;
		organizationId: string;
		action: string;
		actor: Actor;
		metadata: Record<string, unknown>;
		now: string;
	},
	written: SQL | undefined,
) {
	const auditEvents = coreAuditWriteTable(db);
	return db
		.insert(auditEvents)
		.select(
			// billing_accounts is keyed by organization: at most one row, only once written.
			db
				.select({
					id: sql<string>`${event.id}`.as("id"),
					organizationId: sql<string>`${event.organizationId}`.as(
						"organization_id",
					),
					actorId: sql<string>`${event.actor.id}`.as("actor_id"),
					actorType: sql<string>`${event.actor.type}`.as("actor_type"),
					action: sql<string>`${event.action}`.as("action"),
					resourceType: sql<string>`'billing_account'`.as("resource_type"),
					resourceId: sql<string>`${event.organizationId}`.as("resource_id"),
					metadata:
						sql`${sql.param(event.metadata, auditEvents.metadata)}::jsonb`.as(
							"metadata",
						),
					ipAddress: sql<null>`NULL`.as("ip_address"),
					userAgent: sql<null>`NULL`.as("user_agent"),
					timestamp:
						sql<Date>`date_trunc('second', ${event.now}::timestamptz)`.as(
							"timestamp",
						),
				})
				.from(billingAccounts)
				.where(written),
		)
		.onConflictDoNothing();
}

export async function assignInternalPlan(
	db: DbClient,
	input: {
		organizationId: string;
		planKey: OrganizationFeaturePlanKey;
		idempotencyKey: string;
		reason: string;
		/** When the previous plan comes back; without it the plan renews monthly. */
		endsAt?: string;
	},
	actor: Actor,
	now: string,
) {
	const auditId = `internal-plan:${input.organizationId}:${input.idempotencyKey}`;
	const request = JSON.stringify(input);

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
	const running = current && timedAssignment(current.account);
	if (running)
		throw new BillingConflictError(
			`A plan with an end date is running; end assignment ${running.key} first`,
		);
	// The cutoff is compared as text, so it is stored in one format.
	const endsAt = input.endsAt ? new Date(input.endsAt).toISOString() : null;
	if (endsAt && !current)
		throw new BillingConflictError(
			"An organization without a billing account has no plan to return to",
		);
	const previous: PreviousBillingState | null =
		endsAt && current
			? {
					planVersionId: current.account.planVersionId,
					status: current.account.status,
					billingMode: current.account.billingMode,
					periodStart: current.account.periodStart,
					periodEnd: current.account.periodEnd,
					overageEnabled: current.account.overageEnabled,
					hardSpendLimitMicros: current.account.hardSpendLimitMicros,
					includedCreditsOverride: current.account.includedCreditsOverride,
					features: organization.features ?? {},
					internalPlanAssignment:
						current.account.metadata.internalPlanAssignment ?? null,
				}
			: null;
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
			...(previous && {
				endsAt,
				previous: previous as unknown as JsonValue,
			}),
		},
	};
	const accountFence = and(
		eq(
			billingAccounts.entitlementVersion,
			current?.account.entitlementVersion ?? 0,
		),
		isNull(billingAccounts.stripeCustomerId),
		isNull(billingAccounts.stripeSubscriptionId),
		noLiveReservations(input.organizationId, now),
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
					// Trying a plan means its own credits, not the organization's override.
					...(previous && { includedCreditsOverride: null }),
					entitlementVersion: (current?.account.entitlementVersion ?? 0) + 1,
					metadata,
					updatedAt: now,
				},
				setWhere: accountFence,
			}),
		buildSetFeaturesStatement(
			db,
			input.organizationId,
			DEFAULT_ORGANIZATION_FEATURES_BY_PLAN[input.planKey],
			now,
			assigned,
		),
		buildAuditStatement(
			db,
			{
				id: auditId,
				organizationId: input.organizationId,
				action: "billing.internal_plan_assigned",
				actor,
				metadata: {
					request,
					planVersionId: plan.id,
					previousPlanVersionId: current?.plan.id ?? null,
					actor,
					reason: input.reason,
					...(previous && { endsAt, previous }),
				},
				now,
			},
			assignedAccount,
		),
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

/**
 * End a plan assigned until a date and put the recorded state back exactly: an
 * ended trial comes back with its old end, for `rollBillingPeriods` to suspend.
 * An assignment ends once, whether at its date or early; a repeat changes
 * nothing. Never touches a Stripe column.
 */
export async function endInternalPlan(
	db: DbClient,
	input: { organizationId: string; assignmentKey: string; reason: string },
	actor: Actor,
	now: string,
): Promise<{ alreadyEnded: boolean }> {
	const { organizationId, assignmentKey } = input;
	const auditId = `internal-plan-end:${organizationId}:${assignmentKey}`;
	if (await readAuditEventById(db, organizationId, auditId))
		return { alreadyEnded: true };
	const current = await getBillingEntitlement(db, organizationId);
	if (current?.account.stripeSubscriptionId)
		throw new BillingConflictError(
			"The organization subscribed through Stripe; its subscription stays",
		);
	const assignment = current && timedAssignment(current.account);
	if (
		!assignment ||
		assignment.key !== assignmentKey ||
		current.account.billingMode !== "internal"
	)
		throw new BillingConflictError(
			"No plan with an end date is running under this assignment key",
		);
	const { features, internalPlanAssignment, ...previousAccount } =
		assignment.previous;
	const { internalPlanAssignment: _ended, ...metadata } =
		current.account.metadata;
	const version = current.account.entitlementVersion;
	const restoredAccount = and(
		eq(billingAccounts.organizationId, organizationId),
		eq(billingAccounts.entitlementVersion, version + 1),
		// The version alone could be another writer's, such as a Stripe webhook.
		sql`(${billingAccounts.metadata} #>> '{lastInternalPlanEnd,key}') = ${assignmentKey}`,
	)!;
	await db.batch([
		db
			.update(billingAccounts)
			.set({
				...previousAccount,
				entitlementVersion: version + 1,
				metadata: {
					...metadata,
					...(internalPlanAssignment !== null && { internalPlanAssignment }),
					lastInternalPlanEnd: { key: assignmentKey, at: now },
				},
				updatedAt: now,
			})
			.where(
				and(
					eq(billingAccounts.organizationId, organizationId),
					eq(billingAccounts.entitlementVersion, version),
					eq(billingAccounts.billingMode, "internal"),
					isNull(billingAccounts.stripeSubscriptionId),
					noLiveReservations(organizationId, now),
				),
			),
		buildSetFeaturesStatement(
			db,
			organizationId,
			features,
			now,
			exists(
				db
					.select({ one: sql`1` })
					.from(billingAccounts)
					.where(restoredAccount),
			),
		),
		buildAuditStatement(
			db,
			{
				id: auditId,
				organizationId,
				action: "billing.internal_plan_ended",
				actor,
				metadata: {
					assignmentKey,
					endsAt: assignment.endsAt,
					endedEarly: now < assignment.endsAt,
					endedPlanVersionId: current.plan.id,
					restored: assignment.previous,
					actor,
					reason: input.reason,
				},
				now,
			},
			restoredAccount,
		),
	]);
	if (!(await readAuditEventById(db, organizationId, auditId)))
		throw new BillingConflictError(
			"Billing entitlement changed or has in-flight reservations; retry the end",
		);
	return { alreadyEnded: false };
}

/**
 * End every assigned plan whose date has passed. One that cannot end yet, for
 * example while a last reservation is live, is reported and tried again on the
 * next tick; its spending has already stopped.
 */
export async function endDueInternalPlans(
	db: DbClient,
	now: string,
): Promise<{
	ended: number;
	failures: { organizationId: string; error: unknown }[];
}> {
	const due = await db
		.select({
			organizationId: billingAccounts.organizationId,
			assignmentKey: sql<string>`${billingAccounts.metadata} #>> '{internalPlanAssignment,key}'`,
		})
		.from(billingAccounts)
		.where(
			and(
				eq(billingAccounts.billingMode, "internal"),
				isNull(billingAccounts.stripeSubscriptionId),
				lte(internalPlanEndsAtSql(billingAccounts.metadata), now),
			),
		)
		.limit(500);
	let ended = 0;
	const failures: { organizationId: string; error: unknown }[] = [];
	for (const plan of due) {
		try {
			await endInternalPlan(
				db,
				{ ...plan, reason: "The assigned plan reached its end date" },
				{ id: "billing-cron", type: "system" },
				now,
			);
			ended++;
		} catch (error) {
			failures.push({ organizationId: plan.organizationId, error });
		}
	}
	return { ended, failures };
}
