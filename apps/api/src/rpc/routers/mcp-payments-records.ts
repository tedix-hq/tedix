import type { getMcpPaymentSpendSummary } from "@tedix/db/queries/mcp-payments-events";
import type {
	McpPaymentAccount,
	McpPaymentEvent,
	McpPaymentReservation,
} from "@tedix/db/schema/mcp-payments";

type PaymentEventOutput = Omit<
	McpPaymentEvent,
	| "requirements"
	| "paymentProof"
	| "paymentResponse"
	| "budgetPolicy"
	| "budgetDecision"
> & {
	requirements: Record<string, unknown> | null;
	paymentProof: Record<string, unknown> | null;
	paymentResponse: Record<string, unknown> | null;
	budgetPolicy: Record<string, unknown> | null;
	budgetDecision: Record<string, unknown> | null;
};

type PaymentAccountOutput = Omit<McpPaymentAccount, "metadata"> & {
	metadata: Record<string, unknown> | null;
};

type PaymentReservationOutput = Omit<McpPaymentReservation, "metadata"> & {
	metadata: Record<string, unknown> | null;
};

export function normalizePaymentEvent(
	row: McpPaymentEvent,
): PaymentEventOutput {
	return {
		...row,
		requirements: row.requirements ?? null,
		paymentProof: row.paymentProof ?? null,
		paymentResponse: row.paymentResponse ?? null,
		budgetPolicy: row.budgetPolicy ?? null,
		budgetDecision: row.budgetDecision ?? null,
	};
}

export function normalizePaymentAccount(
	row: McpPaymentAccount,
): PaymentAccountOutput {
	return {
		...row,
		metadata: row.metadata ?? null,
	};
}

export function normalizePaymentReservation(
	row: McpPaymentReservation,
): PaymentReservationOutput {
	return {
		...row,
		metadata: row.metadata ?? null,
	};
}

export function toSqlTimestamp(date: Date): string {
	return date.toISOString().slice(0, 19).replace("T", " ");
}

export function paymentPolicyId(params: {
	organizationId: string;
	tediId?: string | null;
	appSlug?: string | null;
	toolId?: string | null;
	currency: string;
	network: string;
}): string {
	return [
		"mcp-payment-policy",
		params.organizationId,
		params.tediId ?? "org",
		params.appSlug ?? "*",
		params.toolId ?? "*",
		params.currency,
		params.network,
	]
		.map(encodeURIComponent)
		.join(":");
}

export function paymentAccountId(params: {
	organizationId: string;
	tediId?: string | null;
	appSlug?: string | null;
	network: string;
	asset: string;
	publicAddress: string;
}): string {
	return [
		"mcp-payment-account",
		params.organizationId,
		params.tediId ?? "org",
		params.appSlug ?? "*",
		params.network,
		params.asset,
		params.publicAddress,
	]
		.map(encodeURIComponent)
		.join(":");
}

export function buildSpendTotals(
	summary: Awaited<ReturnType<typeof getMcpPaymentSpendSummary>>,
) {
	const byUnit = new Map<
		string,
		{
			currency: string | null;
			asset: string | null;
			network: string;
			settledCount: number;
			totalAmount: number;
		}
	>();

	for (const row of summary) {
		const key = `${row.currency ?? ""}:${row.asset ?? ""}:${row.network}`;
		const existing = byUnit.get(key);
		if (existing) {
			existing.settledCount += row.settledCount;
			existing.totalAmount += row.totalAmount;
		} else {
			byUnit.set(key, {
				currency: row.currency,
				asset: row.asset,
				network: row.network,
				settledCount: row.settledCount,
				totalAmount: row.totalAmount,
			});
		}
	}

	return [...byUnit.values()].sort((a, b) => b.totalAmount - a.totalAmount);
}
