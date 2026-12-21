import type { BedrockUsageMeterPolicy } from "@tedix/api-contract/schemas/bedrock-usage-meter";
import type { DbClient } from "@tedix/db/client";
import { sumBedrockAccountLedgerCost } from "@tedix/db/queries/billing/bedrock-usage";
import { recordBillingProviderReconciliation } from "@tedix/db/queries/billing/provider-reconciliation";
import type { BedrockUsageReader } from "../lib/aws-bedrock-usage";
import { loadBedrockUsageMeterPolicy } from "../lib/bedrock-meter-config";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	bedrockUsageReaderFromEnv,
	type BedrockUsageMeterEnv,
} from "./bedrock-meter-env";

const DAY_MS = 24 * 60 * 60 * 1000;

function utcDay(ms: number) {
	return new Date(ms).toISOString().slice(0, 10);
}

export interface BedrockCostReconciliationResult {
	status: "not_configured" | "missing_credentials" | "reconciled";
	days: number;
	failures: {
		accountId: string;
		exception: ReturnType<typeof safeExceptionTopology>;
	}[];
}

/**
 * Compare the ledger's Bedrock cost for each metered account with what AWS
 * billed it, per closed UTC day. Cost Explorer may still revise recent days,
 * so each run re-checks the last `days` days. Usage is compared before
 * credits: credits change who pays, not what the calls cost.
 */
export async function reconcileBedrockDailyCost(
	db: DbClient,
	env: BedrockUsageMeterEnv,
	options: {
		now?: Date;
		days?: number;
		reader?: BedrockUsageReader;
		policy?: BedrockUsageMeterPolicy | null;
	} = {},
): Promise<BedrockCostReconciliationResult> {
	const policy =
		options.policy === undefined
			? await loadBedrockUsageMeterPolicy(db)
			: options.policy;
	if (!policy || policy.accounts.length === 0)
		return { status: "not_configured", days: 0, failures: [] };
	const reader = options.reader ?? bedrockUsageReaderFromEnv(env);
	if (!reader) return { status: "missing_credentials", days: 0, failures: [] };

	const now = options.now ?? new Date();
	const todayMs = Date.UTC(
		now.getUTCFullYear(),
		now.getUTCMonth(),
		now.getUTCDate(),
	);
	const startMs = todayMs - (options.days ?? 2) * DAY_MS;
	const failures: BedrockCostReconciliationResult["failures"] = [];
	let days = 0;
	// The credentials read their own account's bill; one account per key.
	for (const account of policy.accounts) {
		try {
			const billed = await reader.readDailyServiceCost({
				startDay: utcDay(startMs),
				endDay: utcDay(todayMs),
			});
			for (const day of billed) {
				const bedrockServices = Object.fromEntries(
					Object.entries(day.services).filter(([service]) =>
						/bedrock/i.test(service),
					),
				);
				const providerCostMicros = Object.values(bedrockServices).reduce(
					(sum, micros) => sum + Math.max(0, micros),
					0,
				);
				const periodStart = `${day.day}T00:00:00.000Z`;
				const periodEnd = new Date(
					Date.parse(periodStart) + DAY_MS,
				).toISOString();
				const ledger = await sumBedrockAccountLedgerCost(db, {
					accountId: account.accountId,
					meteredOrganizationId: account.organizationId,
					from: periodStart,
					to: periodEnd,
				});
				await recordBillingProviderReconciliation(db, {
					id: crypto.randomUUID(),
					provider: "aws-bedrock",
					providerResource: account.accountId,
					periodStart,
					periodEnd,
					providerCostMicros,
					ledgerCostMicrosOverride: ledger.costMicros,
					usageRowCountOverride: ledger.rows,
					evidenceRef: `aws-cost-explorer:${account.accountId}:${day.day}`,
					reconciledBy: "job:bedrock-usage-meter",
					metadata: {
						source: "aws-cost-explorer",
						estimated: day.estimated,
						services: bedrockServices,
						meteredCostMicros: ledger.meteredCostMicros,
						gatewayCostMicros: ledger.gatewayCostMicros,
						unpricedLedgerRows: ledger.unpricedRows,
					},
					now: now.toISOString(),
				});
				days++;
			}
		} catch (error) {
			failures.push({
				accountId: account.accountId,
				exception: safeExceptionTopology(error),
			});
		}
	}
	return { status: "reconciled", days, failures };
}
