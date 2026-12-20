import { normalizeBedrockModel } from "@tedix/api-contract/schemas/bedrock-normalization";
import type { getGatewayLedgerCharges } from "@tedix/db/queries/billing/gateway-reconciliation";
import type {
	GatewayReconciliationCoverage,
	NewBillingGatewayReconciliationRow,
} from "@tedix/db/schema/billing-gateway-reconciliations";
import { hasMaterialGatewayDrift } from "../lib/gateway-reconciliation-threshold";
import type { AiGatewayLogRow } from "./gateway-log-client";

/**
 * Put Gateway and ledger model names on one key.
 *
 * The Gateway reports Azure OpenAI calls by bare model (`gpt-6.1-sol`) while
 * the ledger stores the catalog id (`openai/gpt-6.1-sol`). Workers AI models
 * are `@cf/...` on both sides and pass through unchanged.
 */
function normalizeReconciliationKey(
	provider: string,
	model: string,
): { provider: string; model: string } {
	const p = provider.trim().toLowerCase();
	const m = model.trim().toLowerCase();
	if (p === "azure-openai" || p === "openai") {
		return { provider: p, model: `openai/${m.replace(/^openai\//, "")}` };
	}
	if (p === "aws-bedrock")
		return { provider: p, model: normalizeBedrockModel(m) };
	return { provider: p, model: m };
}

function toMicros(usd: number | null | undefined): number {
	return typeof usd === "number" && Number.isFinite(usd) && usd > 0
		? Math.round(usd * 1_000_000)
		: 0;
}

function emptyCoverage(): GatewayReconciliationCoverage {
	return {
		missingCallCount: 0,
		missingCostMicros: 0,
		missingUnpricedCallCount: 0,
		tokenCheckedCallCount: 0,
		tokenMismatchCallCount: 0,
		tokenUnknownCallCount: 0,
		platformOverheadCallCount: 0,
		platformOverheadCostMicros: 0,
	};
}

interface SideTotals {
	ledgerCostMicros: number;
	gatewayCostMicros: number;
	ledgerRowCount: number;
	gatewayRequestCount: number;
	coverage: GatewayReconciliationCoverage;
}

// These Clef classifiers support platform triage. Clef has no customer model
// catalog entry, and its Gateway logs report cost without token usage.
const CLEF_OVERHEAD_SURFACES = new Set<unknown>([
	"agent-turn-triage",
	"agent-reply-label",
	"reply-draft-routing",
]);

export interface GatewayReconciliationInput {
	day: string;
	gatewayId: string;
	computedAt: string;
	ledger: Array<{
		provider: string;
		model: string;
		costMicros: number;
		rowCount: number;
	}>;
	gateway: AiGatewayLogRow[];
	charges: Awaited<ReturnType<typeof getGatewayLedgerCharges>>;
}

type ReconciliationRow = Omit<NewBillingGatewayReconciliationRow, "id">;

/**
 * Merge both sides into reconciliation rows: one per provider and model, and
 * one provider-day total (`model = ''`).
 */
export function buildReconciliationRowData(
	input: GatewayReconciliationInput,
): ReconciliationRow[] {
	const byModel = new Map<
		string,
		SideTotals & { provider: string; model: string }
	>();
	const entry = (provider: string, model: string) => {
		const key = normalizeReconciliationKey(provider, model);
		const id = `${key.provider}\u0000${key.model}`;
		let totals = byModel.get(id);
		if (!totals) {
			totals = {
				...key,
				ledgerCostMicros: 0,
				gatewayCostMicros: 0,
				ledgerRowCount: 0,
				gatewayRequestCount: 0,
				coverage: emptyCoverage(),
			};
			byModel.set(id, totals);
		}
		return totals;
	};
	for (const row of input.ledger) {
		const totals = entry(row.provider, row.model);
		totals.ledgerCostMicros += row.costMicros;
		totals.ledgerRowCount += row.rowCount;
	}
	const charges = new Map(
		input.charges.map((charge) => [charge.gatewayLogId, charge]),
	);
	for (const log of new Map(
		input.gateway.map((log) => [log.id, log]),
	).values()) {
		const totals = entry(log.provider, log.model);
		// Bedrock BYOK prices in Gateway logs are not AWS invoices or Cloudflare charges.
		const reportedCost = totals.provider === "aws-bedrock" ? null : log.cost;
		totals.gatewayCostMicros += toMicros(reportedCost);
		totals.gatewayRequestCount++;
		const coverage = totals.coverage;
		if (
			log.provider === "workers-ai" &&
			(log.metadata?.surface === "lane-lesson" ||
				(CLEF_OVERHEAD_SURFACES.has(log.metadata?.surface) &&
					!charges.has(log.id)))
		) {
			coverage.platformOverheadCallCount++;
			coverage.platformOverheadCostMicros += toMicros(log.cost);
			continue;
		}
		// Failed requests and Gateway response-cache hits incur no provider usage.
		// Provider prompt-cache tokens (usage_metadata) still require a charge.
		if (!log.success || log.cached) continue;
		const charge = charges.get(log.id);
		if (!charge) {
			coverage.missingCallCount++;
			coverage.missingCostMicros += toMicros(reportedCost);
			if (
				reportedCost === null ||
				!Number.isFinite(reportedCost) ||
				reportedCost < 0
			)
				coverage.missingUnpricedCallCount++;
			continue;
		}
		const inputTokens = log.usage_metadata?.input_tokens ?? log.tokens_in;
		const outputTokens = log.usage_metadata?.output_tokens ?? log.tokens_out;
		if (inputTokens === null || outputTokens === null) {
			coverage.tokenUnknownCallCount++;
		} else {
			coverage.tokenCheckedCallCount++;
			if (
				inputTokens !== charge.inputTokens ||
				outputTokens !== charge.outputTokens
			)
				coverage.tokenMismatchCallCount++;
		}
	}

	const byProvider = new Map<string, SideTotals>();
	const rows: ReconciliationRow[] = [];
	const push = (provider: string, model: string, totals: SideTotals) =>
		rows.push({
			day: input.day,
			gatewayId: input.gatewayId,
			provider,
			model,
			ledgerCostMicros: totals.ledgerCostMicros,
			gatewayCostMicros: totals.gatewayCostMicros,
			differenceMicros: totals.ledgerCostMicros - totals.gatewayCostMicros,
			ledgerRowCount: totals.ledgerRowCount,
			gatewayRequestCount: totals.gatewayRequestCount,
			coverage: totals.coverage,
			status:
				totals.gatewayRequestCount === 0 && totals.ledgerRowCount > 0
					? "ledger_only"
					: !hasMaterialGatewayDrift(totals)
						? "matched"
						: totals.coverage.tokenCheckedCallCount +
									totals.coverage.tokenUnknownCallCount ===
							  0
							? "gateway_only"
							: "drift",
			computedAt: input.computedAt,
		});
	for (const totals of byModel.values()) {
		push(totals.provider, totals.model, totals);
		const sum = byProvider.get(totals.provider) ?? {
			ledgerCostMicros: 0,
			gatewayCostMicros: 0,
			ledgerRowCount: 0,
			gatewayRequestCount: 0,
			coverage: emptyCoverage(),
		};
		sum.ledgerCostMicros += totals.ledgerCostMicros;
		sum.gatewayCostMicros += totals.gatewayCostMicros;
		sum.ledgerRowCount += totals.ledgerRowCount;
		sum.gatewayRequestCount += totals.gatewayRequestCount;
		for (const key of Object.keys(sum.coverage) as Array<
			keyof GatewayReconciliationCoverage
		>)
			sum.coverage[key] += totals.coverage[key];
		byProvider.set(totals.provider, sum);
	}
	for (const [provider, totals] of byProvider) push(provider, "", totals);
	return rows.sort(
		(a, b) =>
			a.provider.localeCompare(b.provider) ||
			(a.model ?? "").localeCompare(b.model ?? ""),
	);
}

/** The previous closed UTC day for a run at `scheduledTimeMs`. */
export function previousUtcDay(scheduledTimeMs: number): string {
	const date = new Date(scheduledTimeMs);
	date.setUTCDate(date.getUTCDate() - 1);
	return date.toISOString().slice(0, 10);
}

export function nextUtcDay(day: string): string {
	const date = new Date(`${day}T00:00:00.000Z`);
	date.setUTCDate(date.getUTCDate() + 1);
	return date.toISOString().slice(0, 10);
}
