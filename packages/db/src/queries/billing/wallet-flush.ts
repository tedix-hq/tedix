/** Posts a wallet's aggregated charges to the credit pool. */

import {
	DYNAMIC_WORKER_COST_USD_MICROS,
	DYNAMIC_WORKER_PROVIDER,
} from "@tedix/api-contract/utils/credit-pricing";
import { sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { buildCreditConsumptionStatements } from "./credit-consumption";
import { billingProviderUsage } from "../../schema-pg/tables/billing";

export interface WalletFlushGroup {
	/** Stable within one flush: (kind, period, tedi, member). */
	key: string;
	kind: "code_run" | "ai";
	tediId: string | null;
	userId: string | null;
	periodStart: string;
	periodEnd: string;
	credits: number;
	anonymousLoads: number;
	namedLoads: number;
	runs: number;
	firstAt: string;
}

/**
 * One batch records consumption per group and provider usage per load
 * identity for the daily Cloudflare reconciliation. Every source ref derives
 * from the flush id, so a retried flush records nothing twice.
 *
 * Code runs post no consumption here: the tool-runs meter's allowance now
 * covers them, and meter settlement charges only the overage. Their provider
 * usage rows are still posted — they are both the cost evidence and the
 * meter's used-unit count.
 */
export async function postWalletFlush(
	db: DbClient,
	input: {
		organizationId: string;
		flushId: string;
		groups: WalletFlushGroup[];
		now: string;
	},
): Promise<void> {
	const statements = input.groups
		.filter((group) => group.kind !== "code_run")
		.flatMap((group) =>
			buildCreditConsumptionStatements(db, {
				id: crypto.randomUUID(),
				organizationId: input.organizationId,
				kind: group.kind,
				sourceRef: `wallet:${input.flushId}:${group.key}`,
				tediId: group.tediId,
				userId: group.userId,
				periodStart: group.periodStart,
				periodEnd: group.periodEnd,
				credits: sql<number>`CAST(${group.credits} AS BIGINT)`,
				now: input.now,
			}),
		);
	const providerStatements = [];
	const usage = billingProviderUsage;
	for (const group of input.groups) {
		const loads = [
			["anonymous", group.anonymousLoads],
			["named", group.namedLoads],
		] as const;
		const providerUsage: Array<readonly [string, number]> = loads.filter(
			([, quantity]) => quantity !== 0,
		);
		if (group.kind === "code_run" && providerUsage.length === 0)
			providerUsage.push(["no-worker", 0]);
		for (const [identity, quantity] of providerUsage) {
			const providerCostMicros = quantity * DYNAMIC_WORKER_COST_USD_MICROS;
			if (
				!Number.isSafeInteger(quantity) ||
				quantity < 0 ||
				!Number.isSafeInteger(providerCostMicros) ||
				providerCostMicros < 0
			)
				throw new Error(
					"Provider usage requires non-negative integer quantity and non-negative integer cost micros",
				);
			providerStatements.push(
				db
					.insert(usage)
					.values({
						id: crypto.randomUUID(),
						organizationId: input.organizationId,
						tediId: group.tediId,
						providerUsageId: `wallet:${input.flushId}:${group.key}:${identity}`,
						provider: DYNAMIC_WORKER_PROVIDER,
						model: "dynamic-worker",
						usageKind: "other",
						unit: "units",
						quantity,
						providerCostMicros,
						providerCostQuality: "estimated",
						occurredAt: group.firstAt,
						createdAt: input.now,
						metadata: {
							surface: "gateway_model_code",
							identity,
							runs: group.runs,
						},
					})
					.onConflictDoNothing(),
			);
		}
	}
	const batch = [...statements, ...providerStatements];
	if (batch.length > 0)
		await db.batch(batch as unknown as Parameters<typeof db.batch>[0]);
}
