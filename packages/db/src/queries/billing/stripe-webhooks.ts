import {
	billingAccounts,
	stripeWebhookEvents,
} from "../../schema-pg/tables/billing";
/** Canonical billing stripe-webhooks queries. */

import type { AuditActorType } from "@tedix/api-contract/schemas/audit";
import { and, eq, exists, gt, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	type BillingAccount,
	type BillingAccountStatus,
	type BillingPlanVersion,
	type StripeWebhookEvent,
} from "../../schema/billing";
import { coreAuditWriteTable } from "../audit-delivery/tables";
import { buildApplyOrganizationPlanFeaturesStatement } from "../organizations/features";
import { buildUpdateStripeBillingAccountStatement } from "./billing-accounts";
import { buildSetPayAsYouGoStatements } from "./credit-top-ups";
import { requireActiveBillingPlan } from "./plans";
import {
	buildMarkStripeWebhookEventProcessedStatement,
	type StripeWebhookLease,
} from "./stripe-webhook-lease";

export async function claimStripeWebhookEvent(
	db: DbClient,
	input: {
		eventId: string;
		eventType: string;
		entityKey: string;
		eventCreatedAt: number;
		now: string;
		leaseExpiresAt: string;
	},
): Promise<{ claimed: boolean; event: StripeWebhookEvent }> {
	const [claimed] = await db
		.insert(stripeWebhookEvents)
		.values({
			eventId: input.eventId,
			eventType: input.eventType,
			entityKey: input.entityKey,
			eventCreatedAt: input.eventCreatedAt,
			status: "processing",
			attemptCount: 1,
			leaseExpiresAt: input.leaseExpiresAt,
			createdAt: input.now,
			updatedAt: input.now,
		})
		.onConflictDoUpdate({
			target: stripeWebhookEvents.eventId,
			set: {
				status: "processing",
				attemptCount: sql`${stripeWebhookEvents.attemptCount} + 1`,
				leaseExpiresAt: input.leaseExpiresAt,
				lastError: null,
				updatedAt: input.now,
			},
			setWhere: or(
				eq(stripeWebhookEvents.status, "failed"),
				and(
					eq(stripeWebhookEvents.status, "processing"),
					lte(stripeWebhookEvents.leaseExpiresAt, input.now),
				),
			),
		})
		.returning();
	if (claimed) return { claimed: true, event: claimed };
	const [existing] = await db
		.select()
		.from(stripeWebhookEvents)
		.where(eq(stripeWebhookEvents.eventId, input.eventId))
		.limit(1);
	if (!existing) throw new Error("Failed to load Stripe webhook receipt");
	return { claimed: false, event: existing };
}

export async function hasNewerProcessedStripeWebhookEvent(
	db: DbClient,
	input: {
		entityKey: string;
		eventCreatedAt: number;
		eventId: string;
	},
): Promise<boolean> {
	const [newer] = await db
		.select({ eventId: stripeWebhookEvents.eventId })
		.from(stripeWebhookEvents)
		.where(
			and(
				eq(stripeWebhookEvents.entityKey, input.entityKey),
				eq(stripeWebhookEvents.status, "processed"),
				gt(stripeWebhookEvents.eventCreatedAt, input.eventCreatedAt),
				sql`${stripeWebhookEvents.eventId} <> ${input.eventId}`,
			),
		)
		.limit(1);
	return Boolean(newer);
}

export type StripeBillingWebhookOutcome = "applied" | "skipped_stale";

type PayAsYouGoPlan = Pick<
	BillingPlanVersion,
	"planKey" | "allowOverage" | "monthlyPriceMicros"
>;

/**
 * Whether the pay-as-you-go opt-in outlives this change. An admin gives it for
 * the plan and subscription they are on, so it carries over only to the same
 * plan or a more expensive one of the same live subscription. Checking the
 * plan being left, too, keeps an opt-in stored by an earlier downgrade from
 * coming back with the next paid plan.
 */
function payAsYouGoCarriesOver(
	current: PayAsYouGoPlan & {
		status: BillingAccountStatus;
		subscriptionId: string | null;
	},
	next: PayAsYouGoPlan & {
		status: BillingAccountStatus;
		subscriptionId: string | null;
	},
): boolean {
	return (
		current.status !== "cancelled" &&
		next.status !== "cancelled" &&
		current.allowOverage &&
		next.allowOverage &&
		(current.subscriptionId === null ||
			current.subscriptionId === next.subscriptionId) &&
		(current.planKey === next.planKey ||
			next.monthlyPriceMicros > current.monthlyPriceMicros)
	);
}

type StripeBillingWebhookProjection = Omit<
	Parameters<typeof buildUpdateStripeBillingAccountStatement>[1],
	| "organizationId"
	| "planVersionId"
	| "billingMode"
	| "stripeWebhookCustomerKey"
	| "stripeWebhookEventCreatedAt"
	| "endPayAsYouGo"
> & {
	account: Pick<
		BillingAccount,
		| "organizationId"
		| "entitlementVersion"
		| "stripeCustomerId"
		| "stripeEnvironment"
		| "status"
		| "stripeSubscriptionId"
	>;
	/** The plan `account` is on before this event. */
	currentPlan: PayAsYouGoPlan;
	/**
	 * The monthly limit chosen at checkout, when this event starts the
	 * subscription. It never lowers a limit that is already on.
	 */
	startPayAsYouGoCapMicros?: number | null;
	planKey: Parameters<typeof requireActiveBillingPlan>[1];
	/** The plan version the subscription's price sells; defaults to the newest active one. */
	planVersion?: BillingPlanVersion;
	stripeEnvironment: "live" | "test";
	stripeCustomerId: string;
	applyPlanFeatures: boolean;
};

export async function applyStripeBillingWebhook(
	db: DbClient,
	receipt: StripeWebhookLease & Pick<StripeWebhookEvent, "eventCreatedAt">,
	input: StripeBillingWebhookProjection,
): Promise<StripeBillingWebhookOutcome> {
	const { organizationId } = input.account;
	const customerKey = `${input.stripeEnvironment}:${input.stripeCustomerId}`;
	const plan =
		input.planVersion ??
		(await requireActiveBillingPlan(db, input.planKey, input.now));
	const account = () =>
		db
			.select({ organizationId: billingAccounts.organizationId })
			.from(billingAccounts);
	const stale = exists(
		account().where(
			and(
				eq(billingAccounts.organizationId, organizationId),
				eq(billingAccounts.stripeWebhookCustomerKey, customerKey),
				gt(billingAccounts.stripeWebhookEventCreatedAt, receipt.eventCreatedAt),
			),
		),
	);
	const snapshotMatches = exists(
		account().where(
			and(
				eq(billingAccounts.organizationId, organizationId),
				eq(
					billingAccounts.entitlementVersion,
					input.account.entitlementVersion,
				),
				sql`${billingAccounts.stripeCustomerId} IS NOT DISTINCT FROM ${input.account.stripeCustomerId}`,
				sql`${billingAccounts.stripeEnvironment} IS NOT DISTINCT FROM ${input.account.stripeEnvironment}`,
			),
		),
	);
	// Only this transaction can see "applying". The first statement checks the
	// live lease; the remaining statements use that decision for every write.
	const applying = and(
		eq(stripeWebhookEvents.eventId, receipt.eventId),
		eq(stripeWebhookEvents.attemptCount, receipt.attemptCount),
		eq(stripeWebhookEvents.status, "processed"),
		eq(stripeWebhookEvents.outcome, "applying"),
	);
	const admitted = exists(
		db
			.select({ eventId: stripeWebhookEvents.eventId })
			.from(stripeWebhookEvents)
			.where(applying),
	);
	const begin = buildMarkStripeWebhookEventProcessedStatement(
		db,
		{
			...receipt,
			now: input.now,
			outcome: sql`CASE WHEN ${stale} THEN 'skipped_stale' ELSE 'applying' END`,
		},
		or(stale, snapshotMatches),
	).returning({ outcome: stripeWebhookEvents.outcome });
	// Decided from the account this event read; `snapshotMatches` refuses the
	// write when the plan, status or subscription changed since.
	const endPayAsYouGo = !payAsYouGoCarriesOver(
		{
			...input.currentPlan,
			status: input.account.status,
			subscriptionId: input.account.stripeSubscriptionId,
		},
		{
			...plan,
			status: input.status,
			subscriptionId:
				input.stripeSubscriptionId ?? input.account.stripeSubscriptionId,
		},
	);
	const auditEvents = coreAuditWriteTable(db);
	const actor = {
		id: "stripe-webhook",
		type: "system" satisfies AuditActorType,
	};
	// Runs before the account update, so it sees the opt-in being ended.
	const auditEndedPayAsYouGo = db.insert(auditEvents).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("id"),
				organizationId: billingAccounts.organizationId,
				actorId: sql<string>`${actor.id}`.as("actor_id"),
				actorType: sql<AuditActorType>`${actor.type}`.as("actor_type"),
				action: sql<string>`'billing.pay_as_you_go_set'`.as("action"),
				resourceType: sql<string>`'billing_account'`.as("resource_type"),
				resourceId: sql<string>`${billingAccounts.organizationId}`.as(
					"resource_id",
				),
				metadata: sql`${sql.param(
					{
						enabled: false,
						monthlyCapMicros: null,
						reason: "plan_downgraded",
						stripeEventId: receipt.eventId,
						actor,
					},
					auditEvents.metadata,
				)}::jsonb || jsonb_build_object('previousMonthlyCapMicros', ${billingAccounts.hardSpendLimitMicros})`.as(
					"metadata",
				),
				ipAddress: sql<null>`NULL`.as("ip_address"),
				userAgent: sql<null>`NULL`.as("user_agent"),
				timestamp:
					sql<Date>`date_trunc('second', ${input.now}::timestamptz)`.as(
						"timestamp",
					),
			})
			.from(billingAccounts)
			.where(
				and(
					eq(billingAccounts.organizationId, organizationId),
					eq(billingAccounts.overageEnabled, true),
					admitted,
				),
			),
	);
	const updateAccount = buildUpdateStripeBillingAccountStatement(
		db,
		{
			...input,
			organizationId,
			planVersionId: plan.id,
			billingMode: "stripe",
			stripeWebhookCustomerKey: customerKey,
			stripeWebhookEventCreatedAt: receipt.eventCreatedAt,
			endPayAsYouGo,
		},
		admitted,
	);
	const startCapMicros = input.startPayAsYouGoCapMicros ?? null;
	// Runs after the account update, so it reads the new plan and what the
	// plan change left of an earlier opt-in.
	const startPayAsYouGo =
		startCapMicros === null
			? null
			: buildSetPayAsYouGoStatements(
					db,
					{
						organizationId,
						enabled: true,
						monthlyCapMicros: startCapMicros,
						actor,
						auditDetails: {
							reason: "chosen_at_checkout",
							stripeEventId: receipt.eventId,
						},
						now: input.now,
					},
					and(
						admitted,
						or(
							eq(billingAccounts.overageEnabled, false),
							isNull(billingAccounts.hardSpendLimitMicros),
							lt(billingAccounts.hardSpendLimitMicros, startCapMicros),
						),
					),
				);
	const finish = db
		.update(stripeWebhookEvents)
		.set({ outcome: "applied" })
		.where(applying);
	const [processed] = await db.batch([
		begin,
		...(input.applyPlanFeatures
			? [
					buildApplyOrganizationPlanFeaturesStatement(
						db,
						organizationId,
						input.planKey,
						input.now,
						admitted,
					),
				]
			: []),
		...(endPayAsYouGo ? [auditEndedPayAsYouGo] : []),
		updateAccount,
		...(startPayAsYouGo ? [startPayAsYouGo.audit, startPayAsYouGo.update] : []),
		finish,
	]);
	if (!processed[0])
		throw new Error("Stripe webhook lease or billing account changed");
	return processed[0].outcome === "skipped_stale" ? "skipped_stale" : "applied";
}
