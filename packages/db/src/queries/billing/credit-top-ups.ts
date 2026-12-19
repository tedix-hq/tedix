/**
 * Organization credit settings and top-ups: pay-as-you-go opt-in, operator
 * credit overrides, top-up packs, purchased top-up grants and refunds.
 */

import { readAuditEventById } from "../audit-delivery/read";
import { auditWriteTable } from "../audit-delivery/tables";
import { and, asc, eq, gt, lte, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	epochTimestamp,
	jsonParameter,
	jsonRead,
} from "../../core-store/dialect";
import { billingAccounts as schemaBillingAccounts } from "../../schema/billing";
import {
	billingCreditTopUps as schemaBillingCreditTopUps,
	billingTopUpPackVersions as schemaBillingTopUpPackVersions,
} from "../../schema/billing-credits";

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

/**
 * Admin pay-as-you-go opt-in at EUR 0.01 per credit up to a monthly EUR cap.
 * Writes an audit row naming the actor in the same batch.
 */
export async function setPayAsYouGo(
	db: DbClient,
	input: {
		organizationId: string;
		enabled: boolean;
		monthlyCapMicros: number | null;
		actor: { id: string; type: string };
		now: string;
	},
): Promise<boolean> {
	if (input.enabled && input.monthlyCapMicros === null)
		throw new Error("Pay-as-you-go requires a monthly cap");
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	const auditEvents = auditWriteTable(db);
	const hardSpendLimitMicros = input.enabled ? input.monthlyCapMicros : null;
	const metadata = {
		enabled: input.enabled,
		monthlyCapMicros: hardSpendLimitMicros,
		actor: input.actor,
	};
	const [rows] = await db.batch([
		db
			.update(billingAccounts)
			.set({
				overageEnabled: input.enabled,
				hardSpendLimitMicros,
				updatedAt: input.now,
			})
			.where(eq(billingAccounts.organizationId, input.organizationId))
			.returning({ organizationId: billingAccounts.organizationId }),
		db.insert(auditEvents).select(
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
					metadata: sql<string>`${jsonParameter(db, metadata)}`.as("metadata"),
					ipAddress: sql<null>`NULL`.as("ip_address"),
					userAgent: sql<null>`NULL`.as("user_agent"),
					timestamp: sql<number>`${epochTimestamp(db, input.now)}`.as(
						"timestamp",
					),
				})
				.from(billingAccounts)
				.where(eq(billingAccounts.organizationId, input.organizationId)),
		),
	]);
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
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	const auditEvents = auditWriteTable(db);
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
						metadata: sql<string>`${jsonParameter(db, metadata)}`.as(
							"metadata",
						),
						ipAddress: sql<null>`NULL`.as("ip_address"),
						userAgent: sql<null>`NULL`.as("user_agent"),
						timestamp: sql<number>`${epochTimestamp(db, input.now)}`.as(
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

function topUpPackColumns(pack: typeof schemaBillingTopUpPackVersions) {
	return {
		id: pack.id,
		packKey: pack.packKey,
		version: pack.version,
		name: pack.name,
		currency: pack.currency,
		priceMicros: pack.priceMicros,
		credits: pack.credits,
		validMonths: pack.validMonths,
		stripeLookupKey: pack.stripeLookupKey,
	};
}

export interface TopUpPackRow {
	id: string;
	packKey: string;
	version: number;
	name: string;
	currency: string;
	priceMicros: number;
	credits: number;
	validMonths: number;
	stripeLookupKey: string;
}

/** Active one-time top-up packs for one Stripe environment, smallest first. */
export async function listActiveTopUpPacks(
	db: DbClient,
	input: { stripeEnvironment: "test" | "live"; now: string },
): Promise<TopUpPackRow[]> {
	const billingTopUpPackVersions = coreTable(
		db,
		schemaBillingTopUpPackVersions,
	);
	const newer = alias(billingTopUpPackVersions, "newer");
	return db
		.select(topUpPackColumns(billingTopUpPackVersions))
		.from(billingTopUpPackVersions)
		.where(
			and(
				eq(billingTopUpPackVersions.stripeEnvironment, input.stripeEnvironment),
				eq(billingTopUpPackVersions.status, "active"),
				lte(billingTopUpPackVersions.effectiveAt, input.now),
				notExists(
					db
						.select({ one: sql`1` })
						.from(newer)
						.where(
							and(
								eq(newer.packKey, billingTopUpPackVersions.packKey),
								eq(
									newer.stripeEnvironment,
									billingTopUpPackVersions.stripeEnvironment,
								),
								eq(newer.status, "active"),
								lte(newer.effectiveAt, input.now),
								gt(newer.version, billingTopUpPackVersions.version),
							),
						),
				),
			),
		)
		.orderBy(asc(billingTopUpPackVersions.credits));
}

export async function getTopUpPackVersion(
	db: DbClient,
	input: { id: string; stripeEnvironment: "test" | "live" },
): Promise<TopUpPackRow | null> {
	const billingTopUpPackVersions = coreTable(
		db,
		schemaBillingTopUpPackVersions,
	);
	const [row] = await db
		.select(topUpPackColumns(billingTopUpPackVersions))
		.from(billingTopUpPackVersions)
		.where(
			and(
				eq(billingTopUpPackVersions.id, input.id),
				eq(billingTopUpPackVersions.stripeEnvironment, input.stripeEnvironment),
			),
		)
		.limit(1);
	return row ?? null;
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
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	const billingCreditTopUps = coreTable(db, schemaBillingCreditTopUps);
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
					metadata: sql<string>`${jsonParameter(db, input.metadata ?? {})}`.as(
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
	const billingCreditTopUps = coreTable(db, schemaBillingCreditTopUps);
	const rows = await db
		.update(billingCreditTopUps)
		.set({
			consumedCredits:
				coreStore(db) === "postgres"
					? sql`LEAST(${billingCreditTopUps.credits}, GREATEST(${billingCreditTopUps.consumedCredits},
						CAST((${billingCreditTopUps.credits} * ${refunded} + ${input.amount} - 1) / ${input.amount} AS BIGINT)))`
					: sql`MIN(${billingCreditTopUps.credits}, MAX(${billingCreditTopUps.consumedCredits},
						CAST((${billingCreditTopUps.credits} * ${refunded} + ${input.amount} - 1) / ${input.amount} AS INTEGER)))`,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingCreditTopUps.sourceType, "stripe_checkout"),
				sql`${jsonRead(db, billingCreditTopUps.metadata, ["paymentIntentId"])} = ${input.paymentIntentId}`,
			),
		)
		.returning({ id: billingCreditTopUps.id });
	return rows.length > 0;
}
