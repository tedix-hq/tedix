/** Billing provider-usage row writes and gateway-log reads. */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { billingProviderUsage } from "../../schema-pg/tables/billing";
import { pgTextArray } from "../../core-store/pg-sql";
import { type BillingProviderUsage } from "../../schema/billing-usage";

export async function recordBillingProviderUsage(
	db: DbClient,
	input: {
		id: string;
		organizationId?: string | null;
		tediId?: string | null;
		reservationId?: string | null;
		gatewayLogId?: string | null;
		providerUsageId?: string | null;
		provider: string;
		model: string;
		usageKind: BillingProviderUsage["usageKind"];
		unit: BillingProviderUsage["unit"];
		quantity: number;
		providerCostMicros: number;
		providerCostQuality: BillingProviderUsage["providerCostQuality"];
		occurredAt: string;
		metadata?: Record<string, JsonValue>;
		now: string;
	},
): Promise<BillingProviderUsage> {
	if (
		!Number.isSafeInteger(input.quantity) ||
		input.quantity <= 0 ||
		!Number.isSafeInteger(input.providerCostMicros) ||
		input.providerCostMicros < 0
	) {
		throw new Error(
			"Provider usage requires positive integer quantity and non-negative integer cost micros",
		);
	}
	if (!input.gatewayLogId && !input.providerUsageId) {
		throw new Error(
			"gatewayLogId or providerUsageId is required for provider usage",
		);
	}
	const usage = billingProviderUsage;
	const duplicateConditions = [];
	if (input.gatewayLogId) {
		duplicateConditions.push(eq(usage.gatewayLogId, input.gatewayLogId));
	}
	if (input.providerUsageId) {
		duplicateConditions.push(eq(usage.providerUsageId, input.providerUsageId));
	}
	const [existing] = await db
		.select()
		.from(usage)
		.where(or(...duplicateConditions))
		.limit(1);
	if (existing) return existing;

	const [created] = await db
		.insert(usage)
		.values({
			id: input.id,
			organizationId: input.organizationId ?? null,
			tediId: input.tediId ?? null,
			reservationId: input.reservationId ?? null,
			gatewayLogId: input.gatewayLogId ?? null,
			providerUsageId: input.providerUsageId ?? null,
			provider: input.provider,
			model: input.model,
			usageKind: input.usageKind,
			unit: input.unit,
			quantity: input.quantity,
			providerCostMicros: input.providerCostMicros,
			providerCostQuality: input.providerCostQuality,
			customerMeteringReady: false,
			occurredAt: input.occurredAt,
			metadata: input.metadata ?? {},
			createdAt: input.now,
		})
		.onConflictDoNothing()
		.returning();
	if (created) return created;

	const [raced] = await db
		.select()
		.from(usage)
		.where(or(...duplicateConditions))
		.limit(1);
	if (!raced) throw new Error("Failed to record provider usage");
	return raced;
}

export async function listVoiceProviderUsageByGatewayLogIds(
	db: DbClient,
	gatewayLogIds: readonly string[],
): Promise<
	Array<{
		gatewayLogId: string;
		organizationId: string | null;
		tediId: string | null;
		usageKind: BillingProviderUsage["usageKind"];
		unit: BillingProviderUsage["unit"];
		quantity: number;
		providerCostMicros: number;
		metadata: Record<string, JsonValue>;
	}>
> {
	const unique = [...new Set(gatewayLogIds.filter(Boolean))];
	if (unique.length === 0) return [];
	const usage = billingProviderUsage;
	const rows = await db
		.select({
			gatewayLogId: usage.gatewayLogId,
			organizationId: usage.organizationId,
			tediId: usage.tediId,
			usageKind: usage.usageKind,
			unit: usage.unit,
			quantity: usage.quantity,
			providerCostMicros: usage.providerCostMicros,
			metadata: usage.metadata,
		})
		.from(usage)
		.where(
			and(
				sql`${usage.gatewayLogId} = ANY(${pgTextArray(unique)}::text[])`,
				inArray(usage.usageKind, ["voice_stt", "voice_tts"]),
			),
		);
	return rows.flatMap((row) =>
		row.gatewayLogId
			? [
					{
						gatewayLogId: row.gatewayLogId,
						organizationId: row.organizationId,
						tediId: row.tediId,
						usageKind: row.usageKind,
						unit: row.unit,
						quantity: Number(row.quantity ?? 0),
						providerCostMicros: Number(row.providerCostMicros ?? 0),
						metadata: row.metadata ?? {},
					},
				]
			: [],
	);
}
