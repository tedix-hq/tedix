import { and, asc, eq, inArray, lt, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { pgTextArray } from "../core-store/pg-sql";
import {
	billingUsageCharges,
	billingUsageQuarantines,
} from "../schema-pg/tables/billing";
import { tediCallCosts } from "../schema-pg/tables/tedis";
import { chunkForBoundParams } from "../utils/batch";
import { pendingGatewayCall } from "./pending-gateway-call";

export const CALL_COST_RETENTION_SAMPLE_LIMIT = 64;
/** Maximum expired rows one retention sample page may scan. */
const CALL_COST_RETENTION_SCAN_LIMIT = 500;

export interface CallCostSettlementSampleRow {
	id: string;
	orgId: string | null;
	gatewayLogId: string;
	pending: boolean;
	settled: boolean;
	quarantined: boolean;
}

export interface CallCostRetentionSampleCursor {
	createdAt: string;
	id: string;
}

export interface CallCostRetentionSampleOptions {
	after?: CallCostRetentionSampleCursor | null;
	scanLimit?: number;
	sampleLimit?: number;
}

export interface CallCostRetentionSample {
	hasExpiredRows: boolean;
	rows: CallCostSettlementSampleRow[];
	scannedRows: number;
	scanLimit: number;
	coverageComplete: boolean;
	nextCursor: CallCostRetentionSampleCursor | null;
}

/**
 * Scan at most `scanLimit` expired rows in sweep order `(created_at, id)` and
 * return up to `sampleLimit` pending-settlement rows with a resumable cursor.
 */
export async function readCallCostRetentionSample(
	db: DbClient,
	cutoff: string,
	options?: CallCostRetentionSampleOptions,
): Promise<CallCostRetentionSample> {
	const scanLimit = Math.max(
		1,
		Math.floor(options?.scanLimit ?? CALL_COST_RETENTION_SCAN_LIMIT),
	);
	const sampleLimit = Math.max(
		1,
		Math.floor(options?.sampleLimit ?? CALL_COST_RETENTION_SAMPLE_LIMIT),
	);
	const after = options?.after ?? null;
	const candidates = await db
		.select({
			id: tediCallCosts.id,
			createdAt: tediCallCosts.createdAt,
			orgId: tediCallCosts.orgId,
			billingReservationId: tediCallCosts.billingReservationId,
			provider: tediCallCosts.provider,
			usageKind: tediCallCosts.usageKind,
			success: tediCallCosts.success,
		})
		.from(tediCallCosts)
		.where(
			and(
				lt(tediCallCosts.createdAt, cutoff),
				...(after
					? [
							sql`(${tediCallCosts.createdAt}, ${tediCallCosts.id}) > (${after.createdAt}, ${after.id})`,
						]
					: []),
			),
		)
		.orderBy(asc(tediCallCosts.createdAt), asc(tediCallCosts.id))
		.limit(scanLimit + 1);
	if (candidates.length === 0) {
		let hasExpiredRows = false;
		if (after) {
			const [expired] = await db
				.select({ id: tediCallCosts.id })
				.from(tediCallCosts)
				.where(lt(tediCallCosts.createdAt, cutoff))
				.limit(1);
			hasExpiredRows = Boolean(expired);
		}
		return {
			hasExpiredRows,
			rows: [],
			scannedRows: 0,
			scanLimit,
			coverageComplete: true,
			nextCursor: null,
		};
	}
	const hasMore = candidates.length > scanLimit;
	const page = hasMore ? candidates.slice(0, scanLimit) : candidates;
	const eligibleIds: string[] = [];
	for (const row of page) {
		if (
			row.orgId !== null &&
			row.billingReservationId !== null &&
			(row.provider === null || row.provider !== "tenant") &&
			row.usageKind === null &&
			row.success === true
		) {
			eligibleIds.push(row.id);
		}
	}
	// Fetch settlement by primary key only. Ordering this lookup in SQL could
	// make the planner walk the age index past rows outside the bounded page.
	const pending =
		eligibleIds.length > 0
			? await readSettlementSample(
					db,
					and(
						sql`${tediCallCosts.id} = ANY(${pgTextArray(eligibleIds)}::text[])`,
						pendingGatewayCall(),
					)!,
				)
			: [];
	const byId = new Map(pending.map((row) => [row.id, row]));
	const rows: CallCostSettlementSampleRow[] = [];
	let scannedRows = 0;
	for (const candidate of page) {
		scannedRows++;
		const row = byId.get(candidate.id);
		if (row) rows.push(row);
		if (rows.length === sampleLimit) break;
	}
	const coverageComplete = !hasMore && scannedRows === page.length;
	const lastScanned = page[scannedRows - 1]!;
	return {
		hasExpiredRows: true,
		rows,
		scannedRows,
		scanLimit,
		coverageComplete,
		nextCursor: coverageComplete
			? null
			: { createdAt: lastScanned.createdAt ?? "", id: lastScanned.id },
	};
}

/** Read the exact sample through the reserved-token settlement predicate. */
export async function readCallCostSettlementSample(
	db: DbClient,
	ids: string[],
): Promise<CallCostSettlementSampleRow[]> {
	const rows: CallCostSettlementSampleRow[] = [];
	for (const chunk of chunkForBoundParams(ids, 50)) {
		rows.push(
			...(await readSettlementSample(db, inArray(tediCallCosts.id, chunk))),
		);
	}
	return rows;
}

function readSettlementSample(db: DbClient, filter: SQL) {
	return db
		.select({
			id: tediCallCosts.id,
			orgId: tediCallCosts.orgId,
			gatewayLogId: tediCallCosts.gatewayLogId,
			pending: sql<boolean>`CASE WHEN ${pendingGatewayCall()} THEN 1 ELSE 0 END`
				.mapWith(Boolean)
				.as("pending"),
			settled:
				sql<boolean>`CASE WHEN ${billingUsageCharges.organizationId} = ${tediCallCosts.orgId} THEN 1 ELSE 0 END`
					.mapWith(Boolean)
					.as("settled"),
			quarantined:
				sql<boolean>`CASE WHEN ${billingUsageQuarantines.id} IS NOT NULL AND (${billingUsageQuarantines.organizationId} IS NULL OR ${billingUsageQuarantines.organizationId} = ${tediCallCosts.orgId}) THEN 1 ELSE 0 END`
					.mapWith(Boolean)
					.as("quarantined"),
		})
		.from(tediCallCosts)
		.leftJoin(
			billingUsageCharges,
			eq(billingUsageCharges.gatewayLogId, tediCallCosts.gatewayLogId),
		)
		.leftJoin(
			billingUsageQuarantines,
			eq(billingUsageQuarantines.gatewayLogId, tediCallCosts.gatewayLogId),
		)
		.where(filter);
}
