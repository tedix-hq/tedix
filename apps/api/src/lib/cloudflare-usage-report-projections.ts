import type { AgentUsage } from "@tedix/api-contract/schemas/billing-agent-usage";
import {
	type BillableUsageRow,
	parseDailyBillableUsage,
} from "../jobs/cloudflare-billable-usage-rows";

type CloudflareUsage = NonNullable<AgentUsage["cloudflare"]>;
type CreditBalance = NonNullable<CloudflareUsage["balance"]> & {
	validFrom: string | undefined;
};
type ProviderRow = Exclude<
	ReturnType<typeof parseDailyBillableUsage>,
	string
> & {
	cycleStart: string | undefined;
};

// Cloudflare Startup Program terms: https://www.cloudflare.com/startups/
const WORKERS_AI_CREDIT_COVERAGE_END = "2026-12-01";
const CREDIT_BALANCE_TIMEOUT_MS = 2_000;

export function estimateCreditBalance(
	balance: CreditBalance,
	rows: ProviderRow[],
	until: string,
) {
	const cycleStart = rows.reduce<string | undefined>((latest, row) => {
		const start = row.cycleStart;
		return start && start <= until && (!latest || start > latest)
			? start
			: latest;
	}, undefined);
	if (!cycleStart) return null;
	const validFrom = balance.validFrom;
	const eligibleMicros = rows
		.filter(
			(row) =>
				row.cycleStart === cycleStart &&
				row.day <= until &&
				(!validFrom || row.day >= validFrom) &&
				row.family !== "ai gateway" &&
				(row.family !== "workers ai" ||
					row.day < WORKERS_AI_CREDIT_COVERAGE_END),
		)
		.reduce((sum, row) => sum + row.costMicros, 0);
	return Math.max(
		0,
		balance.remainingCents - Math.max(0, Math.round(eligibleMicros / 10_000)),
	);
}

export function toProviderRows(rows: BillableUsageRow[]) {
	return rows.flatMap((row): ProviderRow[] => {
		const parsed = parseDailyBillableUsage(row);
		if (typeof parsed === "string") return [];
		const cycle = Date.parse(row.BillingPeriodStart ?? "");
		return [
			{
				...parsed,
				cycleStart: Number.isFinite(cycle)
					? new Date(cycle).toISOString().slice(0, 10)
					: undefined,
			},
		];
	});
}

export async function readCreditBalance(
	accountId: string,
	token: string | undefined,
): Promise<CreditBalance | null> {
	if (!token?.trim()) return null;
	try {
		const response = await fetch(
			`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/billing/credits`,
			{
				headers: { Authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(CREDIT_BALANCE_TIMEOUT_MS),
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
				valid_from?: string;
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
		return {
			remainingCents,
			originalCents,
			validFrom: balance?.valid_from?.slice(0, 10),
		};
	} catch {
		console.warn("Cloudflare credit balance request failed");
		return null;
	}
}
