import type { ProviderCreditPool } from "@tedix/api-contract/schemas/runner-providers";
import type { safeExceptionTopology } from "../lib/safe-log-metadata";

/** Younger balances, including an owner's own reading, are left alone. */
export const CREDIT_REFRESH_AFTER_MS = 12 * 3_600_000;

export type Balance = NonNullable<ProviderCreditPool["balance"]>;
export type BalanceRead =
	| { balance: Balance }
	| { failure: string; exception?: ReturnType<typeof safeExceptionTopology> };

export interface CreditRefreshCounts extends Record<string, number> {
	refreshed: number;
	failed: number;
	conflicts: number;
	/** Due pools without an automatic reader. */
	unsupported: number;
}

export const iso = (ms: number) => new Date(ms).toISOString();
export const floorCents = (usd: number) => Math.floor(usd * 100) / 100;
export const ceilCents = (usd: number) => Math.ceil(usd * 100) / 100;
