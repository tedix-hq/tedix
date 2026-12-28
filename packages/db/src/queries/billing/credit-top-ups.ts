/**
 * Organization credit settings and top-ups: pay-as-you-go opt-in, operator
 * credit overrides, purchased top-up grants and refunds. Top-up pack readers
 * live in `./top-up-packs`.
 */

import { readAuditEventById } from "../audit-delivery/read";
import { coreAuditWriteTable } from "../audit-delivery/tables";
import { and, eq, exists, ne, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	billingAccounts,
	billingCreditTopUps,
	billingPlanVersions,
} from "../../schema-pg/tables/billing";

/** A billing change refused because current state conflicts; safe to show the caller. */
export class BillingConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BillingConflictError";
	}
}

/** The organization has no billing account to write to. */
export class BillingAccountNotFoundError extends Error {
	constructor() {
		super("Billing account is not configured");
		this.name = "BillingAccountNotFoundError";
	}
}

type SetPayAsYouGoInput = {
	organizationId: string;
	enabled: boolean;
	monthlyCapMicros: number | null;
	actor: { id: string; type: string };
	now: string;
};

/**
 * The pay-as-you-go write and its audit row, for one batch. Both apply only
 * when the plan offers pay-as-you-go and `guard` holds. When `guard` reads the
 * columns `update` changes, `audit` has to run first.
 */
export function buildSetPayAsYouGoStatements(
	db: DbClient,
	input: SetPayAsYouGoInput & { auditDetails?: Record<string, string> },
	guard?: SQL,
) {
	if (input.enabled && input.monthlyCapMicros === null)
		throw new Error("Pay-as-you-go requires a monthly cap");

	const auditEvents = coreAuditWriteTable(db);
	const hardSpendLimitMicros = input.enabled ? input.monthlyCapMicros : null;
	const metadata = {
		enabled: input.enabled,
		monthlyCapMicros: hardSpendLimitMicros,
		actor: input.actor,
		...input.auditDetails,
	};
	const target = and(
		eq(billingAccounts.organizationId, input.organizationId),
		guard,
		input.enabled
			? and(
					ne(billingAccounts.status, "cancelled"),
					exists(
						db
							.select({ id: billingPlanVersions.id })
							.from(billingPlanVersions)
							.where(
								and(
									eq(billingPlanVersions.id, billingAccounts.planVersionId),
									eq(billingPlanVersions.allowOverage, true),
								),
							),
					),
				)
			: undefined,
	);
	return {
		update: db
			.update(billingAccounts)
			.set({
				overageEnabled: input.enabled,
				hardSpendLimitMicros,
				updatedAt: input.now,
			})
			.where(target)
			.returning({ organizationId: billingAccounts.organizationId }),
		audit: db.insert(auditEvents).select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					organizationId: billingAccounts.organizationId,
					actorId: sql<string>`${input.actor.id}`.as("actor_id"),
					actorType: sql<string>`${input.actor.type}`.as("actor_type"),
					action: sql<string>`'billing.pay_as_you_go_set'`.as("action"),
					resourceType: sql<string>`'billing_account'`.as("resource_type"),
					resourceId: sql<string>`${billingAccounts.organizationId}`.as(
						"resource_id",
					),
					metadata: sql`${sql.param(metadata, auditEvents.metadata)}::jsonb`.as(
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
				.where(target),
		),
	};
}

/**
 * Admin pay-as-you-go opt-in at EUR 0.01 per credit up to a monthly EUR cap.
 * Writes an audit row naming the actor in the same batch. Returns false and
 * writes nothing when the plan no longer offers it, so an opt-in that races a
 * downgrade cannot outlive it.
 */
export async function setPayAsYouGo(
	db: DbClient,
	input: SetPayAsYouGoInput,
): Promise<boolean> {
	const { update, audit } = buildSetPayAsYouGoStatements(db, input);
	const [rows] = await db.batch([update, audit]);
	return rows.length > 0;
}

export interface SetAccountCreditsInput {
	organizationId: string;
	includedCreditsOverride: number | null;
	reason: string;
	actor: { id: string; type: string };
	now: string;
}

/**
 * Operator-only included-credit override. Bumps the entitlement version and
 * writes an audit row in the same batch; the audit insert selects from the
 * updated account, so it records only a change that happened.
 */
export async function setAccountCredits(
	db: DbClient,
	input: SetAccountCreditsInput,
): Promise<{ entitlementVersion: number; previous: number | null } | null> {
	if (
		input.includedCreditsOverride !== null &&
		(!Number.isSafeInteger(input.includedCreditsOverride) ||
			input.includedCreditsOverride < 0)
	)
		throw new Error("Included credits must be a non-negative integer");

	const auditEvents = coreAuditWriteTable(db);
	const [current] = await db
		.select({
			previous: billingAccounts.includedCreditsOverride,
			version: billingAccounts.entitlementVersion,
		})
		.from(billingAccounts)
		.where(eq(billingAccounts.organizationId, input.organizationId))
		.limit(1);
	if (!current) return null;
	const nextVersion = current.version + 1;
	const auditId = `billing-credits:${input.organizationId}:${nextVersion}`;
	const metadata = {
		previousIncludedCreditsOverride: current.previous,
		includedCreditsOverride: input.includedCreditsOverride,
		reason: input.reason,
		actor: input.actor,
		entitlementVersion: nextVersion,
	};
	await db.batch([
		db
			.update(billingAccounts)
			.set({
				includedCreditsOverride: input.includedCreditsOverride,
				entitlementVersion: nextVersion,
				updatedAt: input.now,
			})
			.where(
				and(
					eq(billingAccounts.organizationId, input.organizationId),
					eq(billingAccounts.entitlementVersion, current.version),
				),
			),
		db
			.insert(auditEvents)
			.select(
				db
					.select({
						id: sql<string>`${auditId}`.as("id"),
						organizationId: billingAccounts.organizationId,
						actorId: sql<string>`${input.actor.id}`.as("actor_id"),
						actorType: sql<string>`${input.actor.type}`.as("actor_type"),
						action: sql<string>`'billing.included_credits_set'`.as("action"),
						resourceType: sql<string>`'billing_account'`.as("resource_type"),
						resourceId: sql<string>`${billingAccounts.organizationId}`.as(
							"resource_id",
						),
						metadata:
							sql`${sql.param(metadata, auditEvents.metadata)}::jsonb`.as(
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
							eq(billingAccounts.organizationId, input.organizationId),
							eq(billingAccounts.entitlementVersion, nextVersion),
						),
					),
			)
			.onConflictDoNothing(),
	]);
	const saved = await readAuditEventById(db, input.organizationId, auditId);
	if (!saved)
		throw new BillingConflictError(
			"Billing entitlement changed concurrently; re-read and retry",
		);
	return { entitlementVersion: nextVersion, previous: current.previous };
}

export interface GrantTopUpCreditsInput {
	id: string;
	organizationId: string;
	credits: number;
	sourceType: "stripe_checkout" | "operator_grant";
	sourceRef?: string | null;
	packVersionId?: string | null;
	idempotencyKey: string;
	expiresAt: string;
	metadata?: Record<string, string | number | boolean | null>;
	now: string;
}

/** Idempotently add top-up credits; returns the surviving row. */
export async function grantTopUpCredits(
	db: DbClient,
	input: GrantTopUpCreditsInput,
): Promise<{ id: string; credits: number; expiresAt: string }> {
	if (!Number.isSafeInteger(input.credits) || input.credits <= 0)
		throw new Error("Top-up credits must be a positive integer");

	await db
		.insert(billingCreditTopUps)
		.select(
			db
				.select({
					id: sql<string>`${input.id}`.as("id"),
					organizationId: billingAccounts.organizationId,
					credits: sql<number>`${input.credits}`.as("credits"),
					consumedCredits: sql<number>`0`.as("consumed_credits"),
					sourceType: sql<
						GrantTopUpCreditsInput["sourceType"]
					>`${input.sourceType}`.as("source_type"),
					sourceRef: sql<string | null>`${input.sourceRef ?? null}`.as(
						"source_ref",
					),
					packVersionId: sql<string | null>`${input.packVersionId ?? null}`.as(
						"pack_version_id",
					),
					idempotencyKey: sql<string>`${input.idempotencyKey}`.as(
						"idempotency_key",
					),
					expiresAt: sql<string>`${input.expiresAt}`.as("expires_at"),
					metadata:
						sql`${sql.param(input.metadata ?? {}, billingCreditTopUps.metadata)}::jsonb`.as(
							"metadata",
						),
					createdAt: sql<string>`${input.now}`.as("created_at"),
					updatedAt: sql<string>`${input.now}`.as("updated_at"),
				})
				.from(billingAccounts)
				.where(eq(billingAccounts.organizationId, input.organizationId)),
		)
		.onConflictDoNothing({ target: billingCreditTopUps.idempotencyKey });
	const [row] = await db
		.select({
			id: billingCreditTopUps.id,
			organizationId: billingCreditTopUps.organizationId,
			credits: billingCreditTopUps.credits,
			expiresAt: billingCreditTopUps.expiresAt,
		})
		.from(billingCreditTopUps)
		.where(eq(billingCreditTopUps.idempotencyKey, input.idempotencyKey))
		.limit(1);
	if (!row) throw new BillingAccountNotFoundError();
	if (row.organizationId !== input.organizationId)
		throw new BillingConflictError(
			"Top-up idempotency key belongs to another organization",
		);
	return { id: row.id, credits: row.credits, expiresAt: row.expiresAt };
}

/**
 * A refunded top-up stops being spendable in proportion to the refund. The
 * unused part is forfeited by raising `consumed_credits`; repeated or partial
 * refund events only ever move it up, so replays are harmless.
 */
export async function forfeitRefundedTopUp(
	db: DbClient,
	input: {
		paymentIntentId: string;
		amount: number;
		amountRefunded: number;
		now: string;
	},
): Promise<boolean> {
	if (
		!Number.isSafeInteger(input.amount) ||
		input.amount <= 0 ||
		!Number.isSafeInteger(input.amountRefunded) ||
		input.amountRefunded < 0
	)
		throw new Error("Refund amounts must be non-negative integers");
	const refunded = Math.min(input.amountRefunded, input.amount);

	const rows = await db
		.update(billingCreditTopUps)
		.set({
			consumedCredits: sql`LEAST(${billingCreditTopUps.credits}, GREATEST(${billingCreditTopUps.consumedCredits},
						CAST((${billingCreditTopUps.credits} * ${refunded} + ${input.amount} - 1) / ${input.amount} AS BIGINT)))`,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingCreditTopUps.sourceType, "stripe_checkout"),
				sql`(${billingCreditTopUps.metadata}->>'paymentIntentId') = ${input.paymentIntentId}`,
			),
		)
		.returning({ id: billingCreditTopUps.id });
	return rows.length > 0;
}
