/** Billing settlement and reconciliation queries. */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, gte, isNotNull, lt, notExists, sql } from "drizzle-orm";
import { union } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead } from "../../core-store/dialect";
import {
	type BillingProviderReconciliation,
	billingProviderReconciliations as schemaBillingProviderReconciliations,
} from "../../schema/billing";
import {
	anyBillingReservation,
	billingUsageCharges as schemaBillingUsageCharges,
	billingUsageQuarantines as schemaBillingUsageQuarantines,
	billingUsageReservations as schemaBillingUsageReservations,
} from "../../schema/billing-usage";
import { providerExecutionAttempts as schemaProviderExecutionAttempts } from "../../schema/provider-executions";
import { tediCallCosts } from "../../schema/tedi-usage";

export interface BillingSettlementHealth {
	unsettledReservedSuccessCount: number;
	oldestUnsettledAt: string | null;
	latestSettledAt: string | null;
	quarantined24h: number;
}

/**
 * `unsettledSince` bounds the unsettled count to calls whose reservation was
 * created after it. Without a bound this walked every recorded model call
 * (about a million rows, 5.4 s) and held up every other read of the database,
 * sign-in lookups included, while it ran.
 */
export async function getBillingSettlementHealth(
	db: DbClient,
	since24h: string,
	unsettledSince: string,
): Promise<BillingSettlementHealth> {
	const postgres = coreStore(db) === "postgres";
	const reservationsTable = coreTable(db, schemaBillingUsageReservations);
	const attemptsTable = coreTable(db, schemaProviderExecutionAttempts);
	const callsTable = coreTable(db, tediCallCosts);
	const chargesTable = coreTable(db, schemaBillingUsageCharges);
	const quarantinesTable = coreTable(db, schemaBillingUsageQuarantines);
	const recentReservations = db
		.select({ id: sql<string>`${reservationsTable.id}`.as("id") })
		.from(
			postgres
				? sql`${reservationsTable}`
				: sql`${reservationsTable} INDEXED BY idx_billing_reservation_newest`,
		)
		.where(
			and(
				postgres
					? sql`${reservationsTable.createdAt} >= ''`
					: anyBillingReservation,
				gte(reservationsTable.createdAt, unsettledSince),
			),
		);
	const recentWalletHolds = db
		.select({
			id: sql<string>`${attemptsTable.billingReservationId}`.as("id"),
		})
		.from(attemptsTable)
		.where(
			and(
				gte(attemptsTable.authorizedAt, unsettledSince),
				isNotNull(attemptsTable.billingReservationId),
			),
		);
	// UNION counts a call once even when its hold has both kinds of evidence.
	const recentReservationIds = union(recentReservations, recentWalletHolds).as(
		"recent_reservation_ids",
	);
	// One D1 batch reads every figure from the same snapshot.
	const [calls, charges, quarantines] = await db.batch([
		db
			.select({
				unsettledReservedSuccessCount: sql<number>`COUNT(*)`.as(
					"unsettledReservedSuccessCount",
				),
				oldestUnsettledAt: sql<string | null>`MIN(${callsTable.snapshotAt})`.as(
					"oldestUnsettledAt",
				),
			})
			.from(recentReservationIds)
			// CROSS JOIN keeps recent holds outside the call lookup in SQLite's
			// loop order; an inner join may start with the entire call history.
			.crossJoin(callsTable)
			.where(
				and(
					eq(callsTable.billingReservationId, recentReservationIds.id),
					eq(callsTable.success, true),
					isNotNull(callsTable.orgId),
					notExists(
						db
							.select({ one: sql`1` })
							.from(chargesTable)
							.where(eq(chargesTable.gatewayLogId, callsTable.gatewayLogId)),
					),
					notExists(
						db
							.select({ one: sql`1` })
							.from(quarantinesTable)
							.where(
								eq(quarantinesTable.gatewayLogId, callsTable.gatewayLogId),
							),
					),
				),
			),
		db
			.select({
				latestSettledAt: sql<string | null>`MAX(${chargesTable.createdAt})`.as(
					"latestSettledAt",
				),
			})
			.from(chargesTable),
		db
			.select({
				quarantined24h: sql<number>`COUNT(*)`.as("quarantined24h"),
			})
			.from(quarantinesTable)
			.where(gte(quarantinesTable.createdAt, since24h)),
	]);
	const row: Record<string, unknown> = {
		...calls[0],
		...charges[0],
		...quarantines[0],
	};
	return {
		unsettledReservedSuccessCount: Number(
			row.unsettledReservedSuccessCount ?? 0,
		),
		oldestUnsettledAt:
			typeof row.oldestUnsettledAt === "string" ? row.oldestUnsettledAt : null,
		latestSettledAt:
			typeof row.latestSettledAt === "string" ? row.latestSettledAt : null,
		quarantined24h: Number(row.quarantined24h ?? 0),
	};
}

export async function readBillingProviderReconciliation(
	db: DbClient,
	input: {
		provider: string;
		providerResource: string;
		periodStart: string;
		periodEnd: string;
	},
) {
	const receipts = coreTable(db, schemaBillingProviderReconciliations);
	const [receipt] = await db
		.select({
			status: receipts.status,
			ledgerCostMicros: receipts.ledgerCostMicros,
			providerCostMicros: receipts.providerCostMicros,
			varianceMicros: receipts.varianceMicros,
			usageRowCount: receipts.usageRowCount,
			reconciledAt: receipts.reconciledAt,
		})
		.from(receipts)
		.where(
			and(
				eq(receipts.provider, input.provider),
				eq(receipts.providerResource, input.providerResource),
				eq(receipts.periodStart, input.periodStart),
				eq(receipts.periodEnd, input.periodEnd),
			),
		)
		.limit(1);
	return receipt ?? null;
}

export async function recordBillingProviderReconciliation(
	db: DbClient,
	input: {
		id: string;
		provider: string;
		providerResource: string;
		periodStart: string;
		periodEnd: string;
		providerCostMicros: number;
		evidenceRef: string;
		reconciledBy: string;
		approved?: boolean;
		/**
		 * Ledger total to compare against, when this provider's usage does NOT
		 * live in `billing_usage_charges`.
		 *
		 * Charges hold customer-metered model usage. Provider units that are cost
		 * evidence only — workstation containers, voice — are recorded in
		 * `billing_provider_usage` instead, so the default anti-join finds nothing
		 * and every period would report the provider's full cost as variance.
		 * Callers that own such a ledger pass its total explicitly.
		 */
		ledgerCostMicrosOverride?: number;
		/** Row count behind an overridden ledger total, for the same reason. */
		usageRowCountOverride?: number;
		includeLedgerCredits?: boolean;
		metadata?: Record<string, JsonValue>;
		now: string;
	},
): Promise<BillingProviderReconciliation> {
	if (
		!Number.isSafeInteger(input.providerCostMicros) ||
		input.providerCostMicros < 0
	) {
		throw new Error("Provider reconciliation cost must be non-negative micros");
	}
	const chargesTable = coreTable(db, schemaBillingUsageCharges);
	const providerResourceFilter = sql`(${input.providerResource} = '' OR COALESCE(
		${jsonRead(db, chargesTable.metadata, ["providerResource"])},
		${jsonRead(db, chargesTable.metadata, ["deployment"])},
		''
	) = ${input.providerResource})`;
	const totals = await db
		.select({
			ledgerCostMicros: sql<number>`COALESCE(SUM(${chargesTable.providerCostMicros}), 0)`,
			usageRowCount: sql<number>`COUNT(*)`,
			ledgerCredits: sql<number>`COALESCE(SUM(${chargesTable.credits}), 0)`.as(
				"ledger_credits",
			),
		})
		.from(chargesTable)
		.where(
			and(
				eq(chargesTable.provider, input.provider),
				gte(chargesTable.occurredAt, input.periodStart),
				lt(chargesTable.occurredAt, input.periodEnd),
				providerResourceFilter,
			),
		);
	const ledgerCostMicros =
		input.ledgerCostMicrosOverride ?? Number(totals[0]?.ledgerCostMicros ?? 0);
	const usageRowCount =
		input.usageRowCountOverride ?? Number(totals[0]?.usageRowCount ?? 0);
	const metadata = input.includeLedgerCredits
		? {
				...input.metadata,
				ledgerCredits: Number(totals[0]?.ledgerCredits ?? 0),
			}
		: (input.metadata ?? {});
	const varianceMicros = input.providerCostMicros - ledgerCostMicros;
	const toleranceMicros = Math.max(
		1_000,
		Math.round(input.providerCostMicros * 0.01),
	);
	const status: BillingProviderReconciliation["status"] = input.approved
		? "approved"
		: Math.abs(varianceMicros) <= toleranceMicros
			? "matched"
			: "variance";
	const reconciliations = coreTable(db, schemaBillingProviderReconciliations);
	const [row] = await db
		.insert(reconciliations)
		.values({
			id: input.id,
			provider: input.provider,
			providerResource: input.providerResource,
			periodStart: input.periodStart,
			periodEnd: input.periodEnd,
			ledgerCostMicros,
			providerCostMicros: input.providerCostMicros,
			varianceMicros,
			usageRowCount,
			status,
			evidenceRef: input.evidenceRef,
			reconciledBy: input.reconciledBy,
			reconciledAt: input.now,
			metadata,
			createdAt: input.now,
			updatedAt: input.now,
		})
		.onConflictDoUpdate({
			target: [
				reconciliations.provider,
				reconciliations.providerResource,
				reconciliations.periodStart,
				reconciliations.periodEnd,
			],
			set: {
				ledgerCostMicros,
				providerCostMicros: input.providerCostMicros,
				varianceMicros,
				usageRowCount,
				status,
				evidenceRef: input.evidenceRef,
				reconciledBy: input.reconciledBy,
				reconciledAt: input.now,
				metadata,
				updatedAt: input.now,
			},
		})
		.returning();
	if (!row) throw new Error("Failed to record provider reconciliation");

	await db
		.update(chargesTable)
		.set({ providerReconciledAt: input.now })
		.where(
			and(
				eq(chargesTable.provider, input.provider),
				sql`${chargesTable.occurredAt} >= ${input.periodStart}`,
				sql`${chargesTable.occurredAt} < ${input.periodEnd}`,
				input.providerResource
					? sql`COALESCE(
							${jsonRead(db, chargesTable.metadata, ["providerResource"])},
							${jsonRead(db, chargesTable.metadata, ["deployment"])},
							''
						) = ${input.providerResource}`
					: sql`1 = 1`,
			),
		);
	return row;
}
