import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import {
	type BillingProviderReconciliation,
	billingProviderReconciliations as schemaBillingProviderReconciliations,
} from "../../schema/billing";
import { billingUsageCharges as schemaBillingUsageCharges } from "../../schema/billing-usage";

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
