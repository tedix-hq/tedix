import { coreTable } from "../core-store/client";
import { getColumns } from "drizzle-orm";
import {
	normalizeEffectiveCallCost,
	effectiveCallCostsRelation,
	providerCostEvidenceProjection,
	sourceRetiredProjection,
} from "./billing/provider-cost-evidence";
import {
	and,
	desc,
	eq,
	gte,
	inArray,
	isNull,
	lt,
	lte,
	or,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../client";
import { createDbQueryClient, type DbQueryClient } from "../query-client";
import {
	type NewTediCallCost,
	type TediCallCost,
	tediCallCosts as schemaTediCallCosts,
} from "../schema/tedi-usage";
import { chunkForBoundParams } from "../utils/batch";

// Keep each insert below D1's 100-parameter limit, including provenance columns.
const D1_USAGE_WRITE_CHUNK_SIZE = 2;

/**
 * Insert per-call cost rows ingested from AI Gateway logs.
 *
 * Deduped on `gatewayLogId` (the source gateway log row's own id) so a retried
 * or overlapping ingestion page is a no-op rather than a duplicate row.
 */
export async function insertCallCosts(
	db: DbClient | DbQueryClient | D1Database,
	costs: NewTediCallCost[],
) {
	if (costs.length === 0) return [];
	const query = "prepare" in db ? createDbQueryClient(db) : db;
	const tediCallCosts = coreTable(query, schemaTediCallCosts);
	const rows: TediCallCost[] = [];
	// A Gateway page is 50 rows: 25 parameter-safe statements, one D1 trip.
	for (const page of chunkForBoundParams(costs, 50)) {
		const [first, ...rest] = chunkForBoundParams(
			page,
			D1_USAGE_WRITE_CHUNK_SIZE,
		).map((chunk) =>
			query
				.insert(tediCallCosts)
				.values(chunk)
				.onConflictDoNothing({ target: tediCallCosts.gatewayLogId })
				.returning(),
		);
		if (first) rows.push(...(await query.batch([first, ...rest])).flat());
	}
	return rows;
}

export interface GatewayReportedReceiptCost {
	gatewayLogId: string;
	costUsd: number;
	success: boolean;
}

/**
 * Price call-time receipts from the Gateway log they were keyed by. A receipt
 * row owns attribution the Gateway log cannot carry; ingestion then finds its
 * log id taken and fills in the reported charge here, once. Only unpriced rows
 * of the given source on the given gateway change.
 */
export async function settleGatewayReportedReceiptCosts(
	db: DbClient,
	params: {
		gatewayId: string;
		source: string;
		receipts: GatewayReportedReceiptCost[];
	},
): Promise<void> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const statements = params.receipts.map((receipt) =>
		db
			.update(tediCallCosts)
			.set({
				estimatedCostUsd: receipt.costUsd,
				rawReportedCostUsd: receipt.costUsd,
				costBasis: "gateway_reported",
				costReason: null,
				success: receipt.success,
				dataQuality: receipt.success ? "ok" : "quarantined_failed",
			})
			.where(
				and(
					eq(tediCallCosts.gatewayId, params.gatewayId),
					eq(tediCallCosts.gatewayLogId, receipt.gatewayLogId),
					or(
						eq(tediCallCosts.source, params.source),
						eq(tediCallCosts.costReason, "awaiting_gateway_cost"),
					),
					eq(tediCallCosts.costBasis, "unknown"),
				),
			),
	);
	const [first, ...rest] = statements;
	if (!first) return;
	await db.batch([first, ...rest]);
}

export async function settleVoiceCallCostEstimate(
	db: DbClient,
	params: {
		gatewayLogId: string;
		organizationId: string | null;
		estimatedCostUsd: number;
		rateVersionId: string;
	},
): Promise<void> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	await db
		.update(tediCallCosts)
		.set({
			estimatedCostUsd: params.estimatedCostUsd,
			rateVersionId: params.rateVersionId,
			costBasis: "governed_estimate",
			costReason: null,
			dataQuality: "ok",
		})
		.where(
			and(
				eq(tediCallCosts.gatewayLogId, params.gatewayLogId),
				params.organizationId
					? eq(tediCallCosts.orgId, params.organizationId)
					: undefined,
				eq(tediCallCosts.costBasis, "unknown"),
			),
		);
}

export const PROVIDER_KEY_USAGE_ESTIMATE =
	"provider_usage_estimated_before_dispatch";

/** Reconcile a provisional own-key receipt, or remove it when dispatch was cancelled. */
export async function reconcileProviderKeyCallCostEstimate(
	db: DbQueryClient,
	params: {
		organizationId: string;
		executionId: string;
		actual?: Pick<
			NewTediCallCost,
			| "inputTokens"
			| "outputTokens"
			| "totalTokens"
			| "cacheReadTokens"
			| "cacheWriteTokens"
			| "estimatedCostUsd"
			| "rateVersionId"
			| "callDurationMs"
		>;
	},
): Promise<TediCallCost[]> {
	const cost = coreTable(db, schemaTediCallCosts);
	const where = and(
		eq(cost.orgId, params.organizationId),
		eq(cost.executionId, params.executionId),
		eq(cost.gatewayLogId, `provider-key:${params.executionId}`),
		eq(cost.costReason, PROVIDER_KEY_USAGE_ESTIMATE),
	);
	if (!params.actual) {
		await db.delete(cost).where(where);
		return [];
	}
	return db
		.update(cost)
		.set({ ...params.actual, costReason: null })
		.where(where)
		.returning();
}

/**
 * Confirm a retried Gateway page is already durable before moving its cursor.
 * The gateway predicate prevents a colliding log id from another gateway from
 * being treated as this page's usage. One chunk binds 50 ids plus the gateway,
 * comfortably below D1's 100-parameter ceiling.
 */
export async function getExistingGatewayLogIds(
	db: DbClient,
	gatewayId: string,
	logIds: string[],
): Promise<string[]> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const existing: string[] = [];
	for (const ids of chunkForBoundParams([...new Set(logIds)], 50)) {
		const rows = await db
			.select({ gatewayLogId: tediCallCosts.gatewayLogId })
			.from(tediCallCosts)
			.where(
				and(
					eq(tediCallCosts.gatewayId, gatewayId),
					inArray(tediCallCosts.gatewayLogId, ids),
				),
			);
		existing.push(...rows.map((row) => row.gatewayLogId));
	}
	return existing;
}

export async function getCallCosts(
	db: DbClient,
	tediId: string,
	opts: {
		from?: string;
		to?: string;
		model?: string;
		limit?: number;
	} = {},
) {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const conditions = [eq(tediCallCosts.tediId, tediId)];

	if (opts.from) {
		conditions.push(gte(tediCallCosts.snapshotAt, opts.from));
	}
	if (opts.to) {
		conditions.push(lte(tediCallCosts.snapshotAt, opts.to));
	}
	if (opts.model) {
		conditions.push(eq(tediCallCosts.model, opts.model));
	}

	const rows = await db
		.select({
			...getColumns(tediCallCosts),
			providerCostEvidence: providerCostEvidenceProjection,
			sourceRetired: sourceRetiredProjection,
		})
		.from(effectiveCallCostsRelation(undefined, db))
		.where(and(...conditions))
		.orderBy(desc(tediCallCosts.snapshotAt))
		.limit(opts.limit ?? 500);
	return (
		rows as unknown as Array<
			TediCallCost & {
				providerCostEvidence: string | null;
				sourceRetired: number;
			}
		>
	).map(normalizeEffectiveCallCost);
}

// =============================================================================
// Direct Vertex (GCP-billed) dispatch ledger + platform budget window
// =============================================================================

/**
 * Platform spend window for one provider, read off the base `tedi_call_costs`
 * table — deliberately NOT `effectiveCallCostsRelation(undefined, db)`. A dispatch
 * admission check runs on every upstream call and must stay cheap; reviewed
 * evidence overrides refine reporting later and do not change what admission
 * recorded. `knownCostUsd` counts only `dataQuality='ok'` priced rows; the
 * held-out share stays visible in `quarantinedCalls`.
 */
export interface ProviderSpendWindowTotals {
	callCount: number;
	totalTokens: number;
	knownCostUsd: number;
	quarantinedCalls: number;
}

export async function getProviderSpendWindowTotals(
	db: DbClient | DbQueryClient | D1Database,
	params: {
		provider: string;
		since: string;
		platformWindow?: { until: string };
	},
): Promise<ProviderSpendWindowTotals> {
	const query = "prepare" in db ? createDbQueryClient(db) : db;
	const tediCallCosts = coreTable(query, schemaTediCallCosts);
	const rows = await query
		.select({
			callCount: sql<number>`COUNT(*)`,
			totalTokens: sql<number>`COALESCE(SUM(${tediCallCosts.totalTokens}), 0)`,
			knownCostUsd: sql<number>`COALESCE(SUM(CASE WHEN ${tediCallCosts.dataQuality} = 'ok' AND ${tediCallCosts.estimatedCostUsd} IS NOT NULL AND ${tediCallCosts.estimatedCostUsd} >= 0 THEN ${tediCallCosts.estimatedCostUsd} ELSE 0 END), 0)`,
			quarantinedCalls: sql<number>`COALESCE(SUM(CASE WHEN ${tediCallCosts.dataQuality} != 'ok' THEN 1 ELSE 0 END), 0)`,
		})
		.from(tediCallCosts)
		.where(
			and(
				eq(tediCallCosts.provider, params.provider),
				gte(tediCallCosts.snapshotAt, params.since),
				// Bound the platform read by snapshot time and exclude tenant spend.
				params.platformWindow
					? and(
							lt(tediCallCosts.snapshotAt, params.platformWindow.until),
							isNull(tediCallCosts.orgId),
							isNull(tediCallCosts.tediId),
							eq(tediCallCosts.sessionType, "unattributed"),
						)
					: undefined,
			),
		);
	const row = rows[0];
	return {
		callCount: Number(row?.callCount ?? 0),
		totalTokens: Number(row?.totalTokens ?? 0),
		knownCostUsd: Number(row?.knownCostUsd ?? 0),
		quarantinedCalls: Number(row?.quarantinedCalls ?? 0),
	};
}

/** Observe the core replay identity without attempting a duplicate insert. */
export async function readCallCostGatewayIdentity(
	db: DbQueryClient,
	rowId: string,
	gatewayLogId: string,
): Promise<"same_row" | "missing" | "conflict"> {
	const costs = coreTable(db, schemaTediCallCosts);
	const rows = await db
		.select({ id: costs.id })
		.from(costs)
		.where(eq(costs.gatewayLogId, gatewayLogId))
		.limit(2);
	if (rows.length === 0) return "missing";
	return rows.length === 1 && rows[0]?.id === rowId ? "same_row" : "conflict";
}

/** Attribution and usage evidence for one dispatched direct-Vertex call. */
export interface VertexCallCostInput {
	orgId: string | null;
	tediId?: string | null;
	runId?: string | null;
	workItemId?: string | null;
	/** Ledger source — `vertex-direct:<surface>` (e.g. `vertex-direct:skill-network`). */
	source: string;
	model: string;
	providerBaseUrl?: string | null;
	sessionType?: "tedi" | "tedi_observer" | "kernel" | "unattributed";
	snapshotAt?: string;
	success?: boolean;
	callDurationMs?: number | null;
	tokens?: {
		inputTokens?: number | null;
		outputTokens?: number | null;
		totalTokens?: number | null;
	};
	usageKind?: string | null;
	usageUnit?: string | null;
	usageQuantity?: number | null;
	/** Governed-rate price when the direct deployment scope resolved one. */
	priced?: { costUsd: number; rateVersionId: string } | null;
	/** Why the row could not be priced (`missing_rate`, `invalid_usage`, ...). */
	costReason?: string | null;
	/** Caller-chosen dedupe key; defaults to a fresh `vertex-direct:<uuid>`. */
	gatewayLogId?: string;
}

function nonnegInt(value: number | null | undefined): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: undefined;
}

/** Ledger id of Vertex calls on Tedix's own credential; never billed to the organization. */
export const VERTEX_DIRECT_GATEWAY_ID = "vertex-direct";

/**
 * One `tedi_call_costs` row per dispatched Vertex call. Rows are usage
 * evidence, never customer-billed usage: they carry no `executionId`, so the
 * billing settler deterministically quarantines them (`missing_model_rate` /
 * `missing_provider_unit_rate`) while spend totals and the anomaly detector
 * see the recorded cost. `gatewayId` is the `vertex-direct` sentinel — the
 * dedupe key still makes replays idempotent.
 */
export function buildVertexCallCostRow(
	input: VertexCallCostInput,
): NewTediCallCost {
	const tokens = input.tokens ?? {};
	const inputTokens = nonnegInt(tokens.inputTokens) ?? 0;
	const outputTokens = nonnegInt(tokens.outputTokens) ?? 0;
	const totalTokens =
		nonnegInt(tokens.totalTokens) ?? inputTokens + outputTokens;
	const priced =
		input.success !== false &&
		input.priced &&
		typeof input.priced.costUsd === "number" &&
		Number.isFinite(input.priced.costUsd) &&
		input.priced.costUsd >= 0 &&
		Number.isSafeInteger(Math.round(input.priced.costUsd * 1_000_000))
			? input.priced
			: null;
	const succeeded = input.success !== false;
	const dataQuality = !succeeded
		? "quarantined_failed"
		: priced
			? "ok"
			: "quarantined_no_pricing";
	// The `require_org_id_for_attributed_calls` trigger rejects org-scoped
	// session types with a NULL org_id; demote rather than wedge the insert.
	const requestedType =
		input.sessionType ??
		(input.tediId ? "tedi" : input.orgId ? "kernel" : "unattributed");
	const sessionType =
		requestedType !== "unattributed" && !input.orgId
			? "unattributed"
			: requestedType;
	return {
		id: crypto.randomUUID(),
		tediId: input.tediId ?? null,
		orgId: input.orgId,
		gatewayLogId:
			input.gatewayLogId ??
			`${VERTEX_DIRECT_GATEWAY_ID}:${crypto.randomUUID()}`,
		gatewayId: VERTEX_DIRECT_GATEWAY_ID,
		snapshotAt: input.snapshotAt ?? new Date().toISOString(),
		model: input.model,
		provider: "google-vertex",
		providerBaseUrl: input.providerBaseUrl ?? null,
		runId: input.runId ?? null,
		workItemId: input.workItemId ?? null,
		sessionType,
		source: input.source,
		usageKind: input.usageKind ?? null,
		usageUnit: input.usageUnit ?? null,
		usageQuantity: nonnegInt(input.usageQuantity) ?? null,
		inputTokens,
		outputTokens,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens,
		estimatedCostUsd: priced?.costUsd ?? null,
		callDurationMs: input.callDurationMs ?? null,
		rateVersionId: priced?.rateVersionId ?? null,
		costBasis: priced ? "governed_estimate" : "unknown",
		costReason:
			priced || !succeeded
				? null
				: (input.costReason ?? "unpriced_direct_call"),
		sessionCount: 1,
		success: succeeded,
		cached: false,
		dataQuality,
	};
}
