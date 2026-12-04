import type { AgentUsage } from "@tedix/api-contract/schemas/billing";
import { aiCreditsForProviderCost } from "@tedix/api-contract/utils/credit-pricing";
import {
	listCloudflareDailyCosts,
	listCloudflareWorkersAiReconciliations,
} from "@tedix/db/queries/billing/cloudflare-costs";
import { latestCreditFx } from "@tedix/db/queries/billing/platform-cost-margin";
import {
	resolveFleetAuthorityDb,
	type FleetAuthorityEnv,
} from "./fleet-authority";

type CloudflareUsage = NonNullable<AgentUsage["cloudflare"]>;
type BillingEnv = FleetAuthorityEnv & {
	CF_ACCOUNT_ID?: string;
	CF_BILLING_TOKEN?: string;
};

const DAY_MS = 86_400_000;

async function readCreditBalance(
	accountId: string,
	token: string | undefined,
): Promise<CloudflareUsage["balance"]> {
	if (!token?.trim()) return null;
	try {
		const response = await fetch(
			`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/billing/credits`,
			{
				headers: { Authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(3000),
			},
		);
		if (!response.ok) {
			console.warn("Cloudflare credit balance unavailable", {
				status: response.status,
			});
			return null;
		}
		const body = await response.json<{
			success?: boolean;
			result?: {
				currency?: string;
				has_record?: boolean;
				confirmed_balance_cents?: number;
				original_amount_cents?: number;
			};
		}>();
		const balance = body?.result;
		const remainingCents = balance?.confirmed_balance_cents;
		const originalCents = balance?.original_amount_cents;
		if (
			body?.success !== true ||
			balance?.has_record === false ||
			balance?.currency?.toUpperCase() !== "USD" ||
			typeof originalCents !== "number" ||
			!Number.isSafeInteger(originalCents) ||
			originalCents <= 0 ||
			typeof remainingCents !== "number" ||
			!Number.isSafeInteger(remainingCents) ||
			remainingCents < 0 ||
			remainingCents > originalCents
		)
			return null;
		return { remainingCents, originalCents };
	} catch {
		console.warn("Cloudflare credit balance request failed");
		return null;
	}
}

export async function readCloudflareUsageReport(
	env: BillingEnv,
	window: { from: string; to: string },
): Promise<AgentUsage["cloudflare"]> {
	const accountId = env.CF_ACCOUNT_ID?.trim();
	if (!accountId) return undefined;
	const db = resolveFleetAuthorityDb(env);
	const from = window.from.slice(0, 10);
	const until = window.to.slice(0, 10);
	const midnight = Date.parse(until);
	const yesterday = new Date(midnight - DAY_MS).toISOString().slice(0, 10);
	const pastWeek = new Date(midnight - 7 * DAY_MS).toISOString().slice(0, 10);
	const [costs, receipts, balance, fx] = await Promise.all([
		listCloudflareDailyCosts(
			db,
			from < pastWeek ? from : pastWeek,
			yesterday,
			accountId,
		),
		listCloudflareWorkersAiReconciliations(db, { accountId, from, until }),
		readCreditBalance(accountId, env.CF_BILLING_TOKEN),
		latestCreditFx(db),
	]);
	const recent = costs.filter((row) => row.day >= pastWeek);
	const recentDailyCostMicros =
		new Set(recent.map((row) => row.day)).size === 7
			? recent.reduce((sum, row) => sum + row.costMicros, 0) / 7
			: null;

	let workersAi: CloudflareUsage["workersAi"] = null;
	if (receipts.length > 0) {
		let billedMicros = 0;
		let chargedCredits = 0;
		let neurons: number | null = null;
		let hasCharges = true;
		for (const { providerCostMicros, metadata } of receipts) {
			billedMicros += providerCostMicros;
			if (typeof metadata.ledgerCredits === "number")
				chargedCredits += metadata.ledgerCredits;
			else hasCharges = false;
			if (typeof metadata.neurons === "number")
				neurons = (neurons ?? 0) + metadata.neurons;
		}
		if (hasCharges) {
			workersAi = {
				billedMicros,
				chargedCredits,
				neurons,
				expectedCredits: fx
					? aiCreditsForProviderCost(billedMicros, fx.microUsdPerEur)
					: null,
			};
		}
	}

	return {
		rows: costs
			.filter((row) => row.day >= from)
			.map(({ day, service, costMicros }) => ({ day, service, costMicros })),
		balance,
		recentDailyCostMicros,
		workersAi,
	};
}
