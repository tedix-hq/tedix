import { WEB_SEARCH_COST_SOURCE } from "@tedix/api-contract/schemas/web-search";
import type { DbClient } from "@tedix/db/client";
import { settleGatewayReportedReceiptCosts } from "@tedix/db/queries/tedi-usage";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { AiGatewayLogRow } from "./gateway-log-client";

/**
 * Gateway charges whose log id a call-time receipt already holds. Web search
 * cannot send attribution metadata to the Gateway, so its receipt is written
 * first under the log id and the insert here conflicts; the reported charge is
 * the Gateway's own bill for the search, so it is used as-is.
 */
export function receiptCostsFromConflicts(
	rows: AiGatewayLogRow[],
	insertedLogIds: ReadonlySet<string>,
): { gatewayLogId: string; costUsd: number; success: boolean }[] {
	return rows.flatMap((row) =>
		insertedLogIds.has(row.id) ||
		typeof row.cost !== "number" ||
		!Number.isFinite(row.cost) ||
		row.cost < 0
			? []
			: [{ gatewayLogId: row.id, costUsd: row.cost, success: row.success }],
	);
}

export async function settleReceiptCosts(
	db: DbClient,
	gatewayId: string,
	rows: AiGatewayLogRow[],
	inserted: { gatewayLogId: string }[],
): Promise<void> {
	const receipts = receiptCostsFromConflicts(
		rows,
		new Set(inserted.map((row) => row.gatewayLogId)),
	);
	if (receipts.length === 0) return;
	try {
		await settleGatewayReportedReceiptCosts(db, {
			gatewayId,
			source: WEB_SEARCH_COST_SOURCE,
			receipts,
		});
	} catch (error) {
		// The receipt keeps its unpriced evidence; a later replay may settle it.
		console.warn(
			`[gateway-cost-ingestion] ${gatewayId} receipt cost settlement failed`,
			{ exception: safeExceptionTopology(error) },
		);
	}
}
