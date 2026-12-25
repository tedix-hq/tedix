import type { ProviderCreditPool } from "@tedix/api-contract/schemas/runner-providers";
import { creditBudgetWindow } from "@tedix/api-contract/utils/credit-pool-pacing";
import type { DbClient } from "@tedix/db/client";
import {
	bedrockMeterCoverageId,
	sumBedrockAccountLedgerCost,
} from "@tedix/db/queries/billing/bedrock-usage";
import { getGatewayLogIngestionCursor } from "@tedix/db/queries/gateway-log-ingestion";
import type { BedrockUsageReader } from "../lib/aws-bedrock-usage";
import { BEDROCK_METER_STALE_MS } from "../services/provider-credit-usage";
import {
	type Balance,
	type BalanceRead,
	ceilCents,
	floorCents,
	iso,
} from "./provider-credit-balance";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** How far AWS's daily credit estimate may trail actual usage. */
export const AWS_CREDIT_LAG_MS = 48 * HOUR_MS;
const utcDay = (ms: number) => iso(ms).slice(0, 10);

/** The pool's balance at the meter horizon, from AWS Billing and the ledger. */
export async function readBedrockCreditBalance(
	db: DbClient,
	reader: BedrockUsageReader,
	input: {
		organizationId: string;
		accountId: string;
		pool: ProviderCreditPool;
		nowMs: number;
	},
): Promise<BalanceRead> {
	const { organizationId, accountId, pool, nowMs } = input;
	const cursor = await getGatewayLogIngestionCursor(
		db,
		bedrockMeterCoverageId(organizationId, accountId),
	);
	const asOfMs = cursor ? Date.parse(cursor.lastLogCreatedAt) : Number.NaN;
	if (
		!Number.isFinite(asOfMs) ||
		asOfMs > nowMs ||
		nowMs - asOfMs > BEDROCK_METER_STALE_MS
	)
		return { failure: "the Bedrock usage meter has no current coverage" };
	if (pool.balance && Date.parse(pool.balance.asOf) >= asOfMs)
		return { failure: "the meter has not passed the current balance" };

	const credits = (
		await reader.readCredits({ accountId, now: new Date(nowMs) })
	).filter(
		(credit) =>
			credit.status !== "DISABLED" &&
			(credit.endsAt === null || credit.endsAt > nowMs) &&
			(credit.products.length === 0 ||
				credit.products.some((product) => /bedrock/i.test(product))),
	);
	if (credits.length === 0)
		return { failure: "AWS reports no active credits for Bedrock" };
	if (credits.some((credit) => credit.currency !== "USD"))
		return { failure: "AWS reports credits in a currency other than USD" };
	const creditsUsd = credits.reduce((sum, credit) => sum + credit.remaining, 0);
	if (creditsUsd > pool.originalUsd + 0.005)
		return {
			failure: "AWS reports more credits than the pool's original amount",
		};

	const asOf = iso(asOfMs);
	const ledgerUsd = async (fromMs: number) => {
		if (fromMs >= asOfMs) return 0;
		const cost = await sumBedrockAccountLedgerCost(db, {
			accountId,
			meteredOrganizationId: organizationId,
			from: iso(fromMs),
			to: asOf,
		});
		if (cost.unpricedRows > 0) return null;
		return cost.costMicros / 1_000_000;
	};
	const lagUsd = await ledgerUsd(asOfMs - AWS_CREDIT_LAG_MS);
	if (lagUsd === null)
		return { failure: "recent Bedrock usage has no price yet" };
	const balance: Balance = {
		asOf,
		remainingUsd: floorCents(Math.max(0, creditsUsd - lagUsd)),
	};
	if (pool.budget) {
		const windowStart = creditBudgetWindow(pool.budget.period, asOfMs).start;
		const meteredUsd = await ledgerUsd(windowStart);
		if (meteredUsd === null)
			return { failure: "Bedrock usage this window has no price yet" };
		// Includes the horizon's day: a little later spend counts early, not late.
		const billed = await reader.readDailyServiceCost({
			startDay: utcDay(windowStart),
			endDay: utcDay(asOfMs + DAY_MS),
		});
		const billedUsd =
			billed.reduce(
				(sum, day) =>
					sum +
					Object.entries(day.services)
						.filter(([service]) => /bedrock/i.test(service))
						.reduce((total, [, micros]) => total + Math.max(0, micros), 0),
				0,
			) / 1_000_000;
		balance.windowSpentUsd = ceilCents(Math.max(meteredUsd, billedUsd));
	}
	return { balance };
}
