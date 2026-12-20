/**
 * At 02:00 UTC, match the previous UTC day's Gateway logs to ledger charges.
 * Raw Gateway prices are informational: Azure cached-input pricing can differ
 * from the ledger even when every call is charged. Only missing charges alert
 * in the 08:00 digest. This job never changes charges, credits, or Stripe.
 */

import type { DbQueryClient } from "@tedix/db/query-client";
import type { NewBillingGatewayReconciliationRow } from "@tedix/db/schema/billing-gateway-reconciliations";
import type { BillingSettlementBindings } from "../lib/billing-settlement-mode";
import type { FleetAuthorityEnv } from "../lib/fleet-authority";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	buildReconciliationRowData,
	type GatewayReconciliationInput,
	nextUtcDay,
	previousUtcDay,
} from "./gateway-cost-reconciliation-rows";
import {
	type AiGatewayLogRow,
	GATEWAY_LOG_PAGE_TIMEOUT_MS,
} from "./gateway-log-client";

export { previousUtcDay };

export type GatewayReconciliationEnv = BillingSettlementBindings &
	FleetAuthorityEnv & {
		CF_ACCOUNT_ID?: string;
		/** Same AI Gateway Read credential used by log ingestion. */
		CF_AI_GATEWAY_TOKEN?: string;
		/** The deployment-configured LLM gateway. */
		AI_GATEWAY_LLM_ID?: string;
	};

/** Read the entire closed day, or fail without replacing the previous result. */
async function fetchGatewayDayLogs(
	env: { CF_ACCOUNT_ID: string; CF_AI_GATEWAY_TOKEN: string },
	day: string,
	gatewayId: string,
): Promise<AiGatewayLogRow[]> {
	const logs = new Map<string, AiGatewayLogRow>();
	const start = `${day}T00:00:00.000Z`;
	const end = `${nextUtcDay(day)}T00:00:00.000Z`;
	for (let page = 1; page <= 2_000; page++) {
		const query = new URLSearchParams({
			page: String(page),
			per_page: "50",
			order_by: "created_at",
			order_by_direction: "asc",
			filters: JSON.stringify([
				{
					key: "created_at",
					operator: "gt",
					value: [new Date(Date.parse(start) - 1).toISOString()],
				},
				{ key: "created_at", operator: "lt", value: [end] },
			]),
		});
		const res = await fetch(
			`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/ai-gateway/gateways/${encodeURIComponent(gatewayId)}/logs?${query}`,
			{
				headers: { Authorization: `Bearer ${env.CF_AI_GATEWAY_TOKEN}` },
				signal: AbortSignal.timeout(GATEWAY_LOG_PAGE_TIMEOUT_MS),
			},
		);
		if (!res.ok) throw new Error(`AI Gateway logs returned HTTP ${res.status}`);
		const body = (await res.json()) as {
			success: boolean;
			result: AiGatewayLogRow[];
			result_info?: { total_count?: number; truncated?: boolean };
		};
		if (
			!body.success ||
			!Array.isArray(body.result) ||
			body.result_info?.truncated
		)
			throw new Error("AI Gateway logs returned an incomplete day");
		for (const log of body.result) {
			const time = Date.parse(log.created_at);
			if (
				!log.id ||
				!Number.isFinite(time) ||
				time < Date.parse(start) ||
				time >= Date.parse(end)
			)
				throw new Error(
					"AI Gateway logs returned a row outside the requested day",
				);
			logs.set(log.id, log);
		}
		const total = body.result_info?.total_count;
		if (body.result.length < 50) {
			if (total !== undefined && logs.size < total)
				throw new Error("AI Gateway logs ended before the full day was read");
			return [...logs.values()];
		}
	}
	throw new Error(
		"AI Gateway logs exceeded the daily reconciliation page limit",
	);
}

export function buildReconciliationRows(
	input: GatewayReconciliationInput,
): NewBillingGatewayReconciliationRow[] {
	return buildReconciliationRowData(input).map((row) => ({
		id: crypto.randomUUID(),
		...row,
	}));
}

export interface GatewayReconciliationResult {
	day: string;
	rows: NewBillingGatewayReconciliationRow[];
	gatewayLogs: number;
}

export async function reconcileGatewayCostDay(
	db: DbQueryClient,
	env: { CF_ACCOUNT_ID: string; CF_AI_GATEWAY_TOKEN: string },
	params: { day: string; gatewayId: string; now: string },
): Promise<GatewayReconciliationResult> {
	const {
		sumLedgerCostByProviderModel,
		replaceGatewayReconciliationDay,
		getGatewayLedgerCharges,
	} = await import("@tedix/db/queries/billing/gateway-reconciliation");
	const gateway = await fetchGatewayDayLogs(env, params.day, params.gatewayId);
	const charges = await getGatewayLedgerCharges(db, {
		gatewayId: params.gatewayId,
		gatewayLogIds: gateway.map((log) => log.id),
	});
	const ledger = await sumLedgerCostByProviderModel(db, {
		gatewayId: params.gatewayId,
		sinceInclusive: `${params.day}T00:00:00.000Z`,
		untilExclusive: `${nextUtcDay(params.day)}T00:00:00.000Z`,
	});
	const rows = buildReconciliationRows({
		day: params.day,
		gatewayId: params.gatewayId,
		computedAt: params.now,
		ledger,
		gateway,
		charges,
	});
	await replaceGatewayReconciliationDay(db, {
		day: params.day,
		gatewayId: params.gatewayId,
		rows,
	});
	return { day: params.day, rows, gatewayLogs: gateway.length };
}

export async function runGatewayCostReconciliationTick(
	env: GatewayReconciliationEnv,
	scheduledTimeMs: number,
): Promise<Record<string, number>> {
	const { resolveBillingSettlementMode } =
		await import("../lib/billing-settlement-mode");
	if (resolveBillingSettlementMode(env) !== "managed") return {};
	const missing = (
		["CF_ACCOUNT_ID", "CF_AI_GATEWAY_TOKEN", "AI_GATEWAY_LLM_ID"] as const
	).filter((name) => !env[name]);
	if (missing.length > 0) {
		throw new Error(
			`Gateway cost reconciliation needs ${missing.join(", ")} configured`,
		);
	}
	try {
		const { resolveFleetAuthorityDb } = await import("../lib/fleet-authority");
		const db = resolveFleetAuthorityDb(env);
		const now = new Date().toISOString();
		const result = await reconcileGatewayCostDay(
			db,
			{
				CF_ACCOUNT_ID: env.CF_ACCOUNT_ID as string,
				CF_AI_GATEWAY_TOKEN: env.CF_AI_GATEWAY_TOKEN as string,
			},
			{
				day: previousUtcDay(scheduledTimeMs),
				gatewayId: env.AI_GATEWAY_LLM_ID as string,
				now,
			},
		);
		const totals = result.rows.filter((row) => row.model === "");
		const driftProviders = totals.filter((row) => row.status === "drift");
		const oneSidedModels = result.rows.filter(
			(row) =>
				row.model !== "" &&
				(row.status === "ledger_only" || row.status === "gateway_only"),
		);
		console.log(
			JSON.stringify({
				signal: "billing.gateway.reconciliation",
				day: result.day,
				gatewayLogs: result.gatewayLogs,
				providers: totals.map((row) => ({
					provider: row.provider,
					ledgerCostMicros: row.ledgerCostMicros,
					gatewayCostMicros: row.gatewayCostMicros,
					status: row.status,
					coverage: row.coverage,
				})),
				oneSidedModels: oneSidedModels.length,
			}),
		);
		return {
			rowsWritten: result.rows.length,
			gatewayLogs: result.gatewayLogs,
			driftProviders: driftProviders.length,
			oneSidedModels: oneSidedModels.length,
		};
	} catch (err) {
		console.warn("[gateway-cost-reconciliation] tick failed", {
			exception: safeExceptionTopology(err),
		});
		throw err;
	}
}
