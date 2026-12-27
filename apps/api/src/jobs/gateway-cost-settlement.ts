/**
 * Retryable Gateway cost settlement.
 *
 * Gateway ingestion remains an append-only provider ledger. This job can
 * always reconstruct missing customer charges from unbilled rows, so a
 * transient settlement failure cannot be hidden by an advanced Gateway cursor.
 */

import type { DbClient } from "@tedix/db/client";
import { recordBillingProviderUsage } from "@tedix/db/queries/billing/provider-usage";
import { recordBillingUsageQuarantines } from "@tedix/db/queries/billing/usage-quarantines";
import { recordWalletUsageCharge } from "@tedix/db/queries/billing/settlement";
import type {
	WalletRpc,
	WalletSettleHoldResult,
} from "@tedix/api-contract/schemas/billing-wallet";
import { listUnrecordedProviderUsageCalls } from "@tedix/db/queries/unrecorded-provider-usage";
import {
	commitUnsettledBillableGatewayScan,
	scanUnsettledBillableGatewayCalls,
} from "@tedix/db/queries/unsettled-gateway-calls";
import type { TediCallCost } from "@tedix/db/schema/tedi-usage";
import {
	deterministicSettlementFailure,
	holdUnpricedUsage,
	settlementErrorSignature,
	unpricedUsageReason,
} from "./gateway-cost-settlement-holds";

const SETTLEMENT_BATCH_SIZE = 500;
const PROVIDER_USAGE_BATCH_SIZE = 100;

function billingSource(
	row: TediCallCost,
):
	| "operator"
	| "automation"
	| "observer"
	| "compaction"
	| "kernel"
	| "evaluation"
	| "system" {
	if (
		row.source === "provider-response:runtime:skill-ranking" ||
		row.source === "provider-response:memory:graph-link"
	)
		return "system";
	if (row.sessionType === "tedi_observer") return "observer";
	if (row.sessionType === "kernel") return "kernel";
	if (row.source.includes("compaction")) return "compaction";
	if (
		row.source.includes("cron:") ||
		row.source.includes("schedule") ||
		row.source.includes("automation")
	) {
		return "automation";
	}
	if (row.source.includes("evaluation")) return "evaluation";
	if (row.sessionType === "tedi") return "operator";
	return "system";
}

export interface BillingSettlementResult {
	settled: number;
	failed: number;
	quarantined: number;
	providerUsageRecorded: number;
	remainingAtLeast: number;
	errorSummaries: Array<{ signature: string; count: number }>;
}

/** Return the holds of ended calls that no charge follows. */
export async function releaseUnchargedHolds(
	wallet: WalletRpc,
	holds: Array<{ organizationId: string; holdId: string }>,
): Promise<number> {
	let released = 0;
	for (const { organizationId, holdId } of holds) {
		try {
			const result = (await wallet.wallet(organizationId, "release", {
				holdId,
			})) as { released: boolean };
			if (result.released) released++;
		} catch (error) {
			// The hold still ends by itself at its expiry.
			console.warn(
				JSON.stringify({
					signal: "billing.uncharged_hold_release_failed",
					error: settlementErrorSignature(error),
				}),
			);
		}
	}
	return released;
}

/**
 * Settle each pending Gateway call against its wallet hold. Every billable
 * token call carries a wallet hold id; a hold the wallet does not know is
 * quarantined, never charged another way.
 */
export async function settleUnbilledGatewayCosts(
	db: DbClient,
	wallet: WalletRpc,
	archivePilotOrganizationId?: string,
): Promise<BillingSettlementResult> {
	const now = new Date().toISOString();
	const scan = await scanUnsettledBillableGatewayCalls(db, {
		limit: SETTLEMENT_BATCH_SIZE,
		now,
	});

	let settled = 0;
	let failed = 0;
	let quarantined = 0;
	let providerUsageRecorded = 0;
	const errorCounts = new Map<string, number>();
	const failedRowids: number[] = [];
	for (const { rowid, call } of scan.calls) {
		if (!call.orgId) continue;
		try {
			const holdReason = unpricedUsageReason(call);
			if (holdReason) {
				quarantined += await holdUnpricedUsage(db, call, holdReason, now);
				continue;
			}
			const providerCostMicros = Math.round(call.estimatedCostUsd! * 1_000_000);
			const usageQuality = [
				"provider-response:kernel:context-ranking",
				"provider-response:runtime:skill-ranking",
				"provider-response:kernel:action-selection",
				"provider-response:system:tool-output-quality",
				"provider-response:catalog:category",
				"provider-response:memory:graph-link",
			].includes(call.source ?? "")
				? ("provider_reported" as const)
				: ("gateway_reported" as const);
			const providerCostQuality =
				call.provider === "workers-ai"
					? ("gateway_reported" as const)
					: ("estimated" as const);
			const metadata = {
				gatewayId: call.gatewayId,
				providerResource: call.providerResource,
				deployment: call.deployment,
				dataQuality: call.dataQuality,
				cacheReadTokens: call.cacheReadTokens,
				cacheWriteTokens: call.cacheWriteTokens,
				runId: call.runId,
				workItemId: call.workItemId,
			};
			// A retried call settles the hold once and re-inserts nothing.
			const held = (await wallet.wallet(call.orgId, "settle-hold", {
				holdId: call.billingReservationId!,
				providerCostMicros,
			})) as WalletSettleHoldResult;
			if (!held.found) {
				quarantined += await recordBillingUsageQuarantines(db, [
					{
						gatewayLogId: call.gatewayLogId,
						organizationId: call.orgId,
						reason: "invalid_attribution",
						sourceSnapshotAt: call.snapshotAt,
						metadata: {
							billingReservationId: call.billingReservationId,
							model: call.model,
							provider: call.provider,
							error: "Wallet hold not found",
						},
						createdAt: now,
					},
				]);
				continue;
			}
			await recordWalletUsageCharge(db, {
				id: crypto.randomUUID(),
				organizationId: call.orgId,
				tediId: call.tediId,
				holdId: call.billingReservationId!,
				gatewayLogId: call.gatewayLogId,
				provider: call.provider ?? "unknown",
				model: call.model,
				source: billingSource(call),
				inputTokens: call.inputTokens,
				outputTokens: call.outputTokens,
				providerCostMicros,
				credits: held.credits,
				periodStart: held.periodStart,
				periodEnd: held.periodEnd,
				usageQuality,
				providerCostQuality,
				meteringReady: call.totalTokens > 0,
				rateCardVersion: call.rateVersionId ?? "gateway-reported",
				occurredAt: call.snapshotAt,
				metadata: {
					...metadata,
					runId: held.runId ?? call.runId,
					reservation: held.metadata,
				} as never,
				now,
				...(call.orgId === archivePilotOrganizationId
					? { archiveCallCostId: call.id }
					: {}),
			});
			settled++;
		} catch (error) {
			let failure = error;
			const deterministicReason = deterministicSettlementFailure(error);
			if (deterministicReason) {
				try {
					quarantined += await recordBillingUsageQuarantines(db, [
						{
							gatewayLogId: call.gatewayLogId,
							organizationId: call.orgId,
							reason: deterministicReason,
							sourceSnapshotAt: call.snapshotAt,
							metadata: {
								billingReservationId: call.billingReservationId,
								model: call.model,
								provider: call.provider,
								error: settlementErrorSignature(error),
							},
							createdAt: now,
						},
					]);
					continue;
				} catch (quarantineError) {
					failure = quarantineError;
				}
			}
			failed++;
			failedRowids.push(rowid);
			const signature = settlementErrorSignature(failure);
			errorCounts.set(signature, (errorCounts.get(signature) ?? 0) + 1);
		}
	}
	try {
		await commitUnsettledBillableGatewayScan(db, scan, { failedRowids, now });
	} catch (error) {
		// Settled rows are durable; an unmoved watermark only re-reads them.
		console.warn(
			JSON.stringify({
				signal: "billing.settlement.cursor_failed",
				error: settlementErrorSignature(error),
			}),
		);
	}

	const providerRows = await listUnrecordedProviderUsageCalls(
		db,
		PROVIDER_USAGE_BATCH_SIZE,
	);
	for (const call of providerRows) {
		try {
			const holdReason = unpricedUsageReason(call);
			if (holdReason) {
				quarantined += await holdUnpricedUsage(db, call, holdReason, now);
				continue;
			}
			await recordBillingProviderUsage(db, {
				id: crypto.randomUUID(),
				organizationId: call.orgId,
				tediId: call.tediId,
				reservationId: call.billingReservationId,
				gatewayLogId: call.gatewayLogId,
				provider: call.provider ?? "unknown",
				model: call.model,
				usageKind: call.usageKind as
					| "voice_stt"
					| "voice_tts"
					| "image_generation"
					| "workstation_compute"
					| "other",
				unit: call.usageUnit as
					| "seconds"
					| "characters"
					| "images"
					| "compute_seconds"
					| "units",
				quantity: call.usageQuantity ?? 0,
				providerCostMicros: Math.round(call.estimatedCostUsd! * 1_000_000),
				providerCostQuality:
					call.provider === "workers-ai" ? "gateway_reported" : "estimated",
				occurredAt: call.snapshotAt,
				metadata: {
					gatewayId: call.gatewayId,
					source: call.source,
					dataQuality: call.dataQuality,
				},
				now,
			});
			providerUsageRecorded++;
		} catch (error) {
			failed++;
			const signature = settlementErrorSignature(error);
			errorCounts.set(signature, (errorCounts.get(signature) ?? 0) + 1);
		}
	}

	const errorSummaries = [...errorCounts.entries()]
		.map(([signature, count]) => ({ signature, count }))
		.sort(
			(a, b) => b.count - a.count || a.signature.localeCompare(b.signature),
		);
	if (errorSummaries.length > 0) {
		console.error(
			JSON.stringify({
				signal: "billing.settlement.failed",
				failed,
				errorSummaries,
			}),
		);
	}
	return {
		settled,
		failed,
		quarantined,
		providerUsageRecorded,
		remainingAtLeast:
			scan.calls.length === SETTLEMENT_BATCH_SIZE ||
			scan.moreAbove ||
			providerRows.length === PROVIDER_USAGE_BATCH_SIZE
				? 1
				: 0,
		errorSummaries,
	};
}
