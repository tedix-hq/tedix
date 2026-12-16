import { coreTable } from "../core-store/client";
import { getColumns } from "drizzle-orm";
import {
	normalizeEffectiveCallCost,
	effectiveCallCostsRelation,
	effectiveCostKnown,
	effectiveCostUsd,
	providerCostEvidenceProjection,
	sourceRetiredProjection,
	reviewedCostMicros,
} from "./billing/provider-cost-evidence";
import {
	reviewedProviderCostSummary as costSummary,
	type ReviewedProviderCostSummary as CostSummary,
} from "@tedix/api-contract/schemas/cost-provenance";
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
import { tediRuntimeEvents as schemaTediRuntimeEvents } from "../schema/cognitive-runtime";
import {
	type NewTediCallCost,
	type TediCallCost,
	tediCallCosts as schemaTediCallCosts,
} from "../schema/tedis";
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

export interface CallCostTotals extends CostSummary {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	estimatedCostUsd: number | null;
	callCount: number;
}

/**
 * Sum token/cost totals for a tedi over an optional window.
 *
 * Rows with `dataQuality !== 'ok'` are excluded from `estimatedCostUsd` (their
 * cost is not trustworthy) but still counted in `callCount` for visibility.
 */
export async function getCallCostTotals(
	db: DbClient,
	tediId: string,
	opts: { from?: string; to?: string } = {},
): Promise<CallCostTotals> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const conditions = [eq(tediCallCosts.tediId, tediId)];
	if (opts.from) conditions.push(gte(tediCallCosts.snapshotAt, opts.from));
	if (opts.to) conditions.push(lte(tediCallCosts.snapshotAt, opts.to));

	const rows = await db
		.select({
			inputTokens: sql<number>`COALESCE(SUM(${tediCallCosts.inputTokens}), 0)`,
			outputTokens: sql<number>`COALESCE(SUM(${tediCallCosts.outputTokens}), 0)`,
			cacheReadTokens: sql<number>`COALESCE(SUM(${tediCallCosts.cacheReadTokens}), 0)`,
			cacheWriteTokens: sql<number>`COALESCE(SUM(${tediCallCosts.cacheWriteTokens}), 0)`,
			totalTokens: sql<number>`COALESCE(SUM(${tediCallCosts.totalTokens}), 0)`,
			reviewedEstimateRowCount: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN 1 ELSE 0 END), 0)`,
			reviewedEstimateTokens: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN ${tediCallCosts.totalTokens} ELSE 0 END), 0)`,
			reviewedEstimateMicros: sql<number>`COALESCE(SUM(${reviewedCostMicros}), 0)`,
			sourceRetiredRowCount: sql<number>`COALESCE(SUM(${sourceRetiredProjection}), 0)`,
			knownSubtotalUsd: sql<number>`COALESCE(SUM(CASE WHEN ${effectiveCostKnown} THEN ${effectiveCostUsd} ELSE 0 END), 0)`,
			pricedRowCount: sql<number>`SUM(CASE WHEN ${effectiveCostKnown} THEN 1 ELSE 0 END)`,
			unpricedRowCount: sql<number>`SUM(CASE WHEN NOT ${effectiveCostKnown} THEN 1 ELSE 0 END)`,
			unpricedTokens: sql<number>`SUM(CASE WHEN NOT ${effectiveCostKnown} THEN ${tediCallCosts.totalTokens} ELSE 0 END)`,
			callCount: sql<number>`COUNT(*)`,
		})
		.from(effectiveCallCostsRelation(undefined, db))
		.where(and(...conditions));

	const row = rows[0];
	return {
		inputTokens: Number(row?.inputTokens ?? 0),
		outputTokens: Number(row?.outputTokens ?? 0),
		cacheReadTokens: Number(row?.cacheReadTokens ?? 0),
		cacheWriteTokens: Number(row?.cacheWriteTokens ?? 0),
		totalTokens: Number(row?.totalTokens ?? 0),
		...costSummary({
			knownSubtotalUsd: Number(row?.knownSubtotalUsd ?? 0),
			reviewedEstimateRowCount: Number(row?.reviewedEstimateRowCount ?? 0),
			reviewedEstimateTokens: Number(row?.reviewedEstimateTokens ?? 0),
			reviewedEstimateMicros: Number(row?.reviewedEstimateMicros ?? 0),
			sourceRetiredRowCount: Number(row?.sourceRetiredRowCount ?? 0),
			pricedRowCount: Number(row?.pricedRowCount ?? 0),
			unpricedRowCount: Number(row?.unpricedRowCount ?? 0),
			unpricedTokens: Number(row?.unpricedTokens ?? 0),
		}),
		estimatedCostUsd:
			Number(row?.pricedRowCount ?? 0) > 0 &&
			Number(row?.unpricedRowCount ?? 0) === 0
				? Number(row?.knownSubtotalUsd ?? 0)
				: null,
		callCount: Number(row?.callCount ?? 0),
	};
}

export interface CallCostModelBreakdown extends CostSummary {
	model: string;
	provider: string | null;
	providerResource: string | null;
	deployment: string | null;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	estimatedCostUsd: number | null;
	rowCount: number;
	sessionCount: number;
}

export interface CallCostSourceBreakdown extends CostSummary {
	source: string;
	sessionType: string;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheWriteTokens: number;
	totalTokens: number;
	totalCostUsd: number | null;
	rowCount: number;
}

/**
 * Per-model and per-source breakdown of a tedi's calls, aggregated in SQL over
 * the same window and cost rules as `getCallCostTotals`, so each breakdown adds
 * up to the totals however many rows the window holds.
 */
export async function getCallCostBreakdowns(
	db: DbClient,
	tediId: string,
	opts: { from?: string; to?: string } = {},
): Promise<{
	models: CallCostModelBreakdown[];
	sources: CallCostSourceBreakdown[];
}> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const conditions = [eq(tediCallCosts.tediId, tediId)];
	if (opts.from) conditions.push(gte(tediCallCosts.snapshotAt, opts.from));
	if (opts.to) conditions.push(lte(tediCallCosts.snapshotAt, opts.to));

	const aggregates = {
		inputTokens: sql<number>`COALESCE(SUM(${tediCallCosts.inputTokens}), 0)`,
		outputTokens: sql<number>`COALESCE(SUM(${tediCallCosts.outputTokens}), 0)`,
		cacheReadTokens: sql<number>`COALESCE(SUM(${tediCallCosts.cacheReadTokens}), 0)`,
		cacheWriteTokens: sql<number>`COALESCE(SUM(${tediCallCosts.cacheWriteTokens}), 0)`,
		totalTokens: sql<number>`COALESCE(SUM(${tediCallCosts.totalTokens}), 0)`,
		reviewedEstimateRowCount: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN 1 ELSE 0 END), 0)`,
		reviewedEstimateTokens: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN ${tediCallCosts.totalTokens} ELSE 0 END), 0)`,
		reviewedEstimateMicros: sql<number>`COALESCE(SUM(${reviewedCostMicros}), 0)`,
		sourceRetiredRowCount: sql<number>`COALESCE(SUM(${sourceRetiredProjection}), 0)`,
		knownSubtotalUsd: sql<number>`COALESCE(SUM(CASE WHEN ${effectiveCostKnown} THEN ${effectiveCostUsd} ELSE 0 END), 0)`,
		pricedRowCount: sql<number>`COALESCE(SUM(CASE WHEN ${effectiveCostKnown} THEN 1 ELSE 0 END), 0)`,
		unpricedRowCount: sql<number>`COALESCE(SUM(CASE WHEN NOT ${effectiveCostKnown} THEN 1 ELSE 0 END), 0)`,
		unpricedTokens: sql<number>`COALESCE(SUM(CASE WHEN NOT ${effectiveCostKnown} THEN ${tediCallCosts.totalTokens} ELSE 0 END), 0)`,
		rowCount: sql<number>`COUNT(*)`,
	};
	const summarize = (row: {
		reviewedEstimateRowCount: number;
		reviewedEstimateTokens: number;
		reviewedEstimateMicros: number;
		sourceRetiredRowCount: number;
		knownSubtotalUsd: number;
		pricedRowCount: number;
		unpricedRowCount: number;
		unpricedTokens: number;
	}) => {
		const summary = costSummary({
			knownSubtotalUsd: Number(row.knownSubtotalUsd),
			reviewedEstimateRowCount: Number(row.reviewedEstimateRowCount),
			reviewedEstimateTokens: Number(row.reviewedEstimateTokens),
			reviewedEstimateMicros: Number(row.reviewedEstimateMicros),
			sourceRetiredRowCount: Number(row.sourceRetiredRowCount),
			pricedRowCount: Number(row.pricedRowCount),
			unpricedRowCount: Number(row.unpricedRowCount),
			unpricedTokens: Number(row.unpricedTokens),
		});
		return {
			summary,
			cost:
				Number(row.pricedRowCount) > 0 && Number(row.unpricedRowCount) === 0
					? Number(row.knownSubtotalUsd)
					: null,
		};
	};

	const providerResource = sql<
		string | null
	>`COALESCE(${tediCallCosts.providerResource}, ${tediCallCosts.providerBaseUrl})`;
	const [modelRows, sourceRows] = await db.batch([
		db
			.select({
				model: tediCallCosts.model,
				provider: tediCallCosts.provider,
				providerResource: sql<
					string | null
				>`MAX(${tediCallCosts.providerResource})`,
				deployment: sql<string | null>`MAX(${tediCallCosts.deployment})`,
				sessionCount: sql<number>`COALESCE(MAX(${tediCallCosts.sessionCount}), 0)`,
				...aggregates,
			})
			.from(effectiveCallCostsRelation(undefined, db))
			.where(and(...conditions))
			.groupBy(tediCallCosts.provider, providerResource, tediCallCosts.model),
		db
			.select({
				source: tediCallCosts.source,
				sessionType: tediCallCosts.sessionType,
				...aggregates,
			})
			.from(effectiveCallCostsRelation(undefined, db))
			.where(and(...conditions))
			.groupBy(tediCallCosts.source, tediCallCosts.sessionType),
	]);

	const models = modelRows.map((row) => {
		const { summary, cost } = summarize(row);
		return {
			model: row.model,
			provider: row.provider ?? null,
			providerResource: row.providerResource ?? null,
			deployment: row.deployment ?? null,
			inputTokens: Number(row.inputTokens),
			outputTokens: Number(row.outputTokens),
			cacheReadTokens: Number(row.cacheReadTokens),
			cacheWriteTokens: Number(row.cacheWriteTokens),
			totalTokens: Number(row.totalTokens),
			...summary,
			estimatedCostUsd: cost,
			rowCount: Number(row.rowCount),
			sessionCount: Number(row.sessionCount),
		};
	});
	const sources = sourceRows.map((row) => {
		const { summary, cost } = summarize(row);
		return {
			source: row.source,
			sessionType: row.sessionType,
			totalInputTokens: Number(row.inputTokens),
			totalOutputTokens: Number(row.outputTokens),
			totalCacheReadTokens: Number(row.cacheReadTokens),
			totalCacheWriteTokens: Number(row.cacheWriteTokens),
			totalTokens: Number(row.totalTokens),
			...summary,
			totalCostUsd: cost,
			rowCount: Number(row.rowCount),
		};
	});
	const byKnownCost = (a: CostSummary, b: CostSummary) =>
		b.knownSubtotalUsd - a.knownSubtotalUsd;
	return {
		models: models.sort(byKnownCost),
		sources: sources.sort(byKnownCost),
	};
}

export interface CallCostHistoryBucket extends CostSummary {
	/** ISO date (YYYY-MM-DD) the bucket covers */
	date: string;
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	estimatedCostUsd: number | null;
	callCount: number;
}

/**
 * Daily-bucketed token/cost history for a tedi over an optional window.
 * Only a `daily` bucket is currently supported (matches the read-side
 * OS usage series); the `bucket` param is reserved for future granularities.
 */
export async function getCallCostHistory(
	db: DbClient,
	tediId: string,
	opts: { from?: string; to?: string; bucket?: "daily" } = {},
): Promise<CallCostHistoryBucket[]> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const conditions = [eq(tediCallCosts.tediId, tediId)];
	if (opts.from) conditions.push(gte(tediCallCosts.snapshotAt, opts.from));
	if (opts.to) conditions.push(lte(tediCallCosts.snapshotAt, opts.to));

	const dateBucket = sql<string>`substr(${tediCallCosts.snapshotAt}, 1, 10)`;

	const rows = await db
		.select({
			date: dateBucket,
			inputTokens: sql<number>`COALESCE(SUM(${tediCallCosts.inputTokens}), 0)`,
			outputTokens: sql<number>`COALESCE(SUM(${tediCallCosts.outputTokens}), 0)`,
			totalTokens: sql<number>`COALESCE(SUM(${tediCallCosts.totalTokens}), 0)`,
			reviewedEstimateRowCount: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN 1 ELSE 0 END), 0)`,
			reviewedEstimateTokens: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN ${tediCallCosts.totalTokens} ELSE 0 END), 0)`,
			reviewedEstimateMicros: sql<number>`COALESCE(SUM(${reviewedCostMicros}), 0)`,
			sourceRetiredRowCount: sql<number>`COALESCE(SUM(${sourceRetiredProjection}), 0)`,
			knownSubtotalUsd: sql<number>`COALESCE(SUM(CASE WHEN ${effectiveCostKnown} THEN ${effectiveCostUsd} ELSE 0 END), 0)`,
			pricedRowCount: sql<number>`SUM(CASE WHEN ${effectiveCostKnown} THEN 1 ELSE 0 END)`,
			unpricedRowCount: sql<number>`SUM(CASE WHEN NOT ${effectiveCostKnown} THEN 1 ELSE 0 END)`,
			unpricedTokens: sql<number>`SUM(CASE WHEN NOT ${effectiveCostKnown} THEN ${tediCallCosts.totalTokens} ELSE 0 END)`,
			callCount: sql<number>`COUNT(*)`,
		})
		.from(effectiveCallCostsRelation(undefined, db))
		.where(and(...conditions))
		.groupBy(dateBucket)
		.orderBy(dateBucket);

	return rows.map((row) => ({
		date: row.date,
		inputTokens: Number(row.inputTokens ?? 0),
		outputTokens: Number(row.outputTokens ?? 0),
		totalTokens: Number(row.totalTokens ?? 0),
		...costSummary({
			knownSubtotalUsd: Number(row.knownSubtotalUsd ?? 0),
			reviewedEstimateRowCount: Number(row.reviewedEstimateRowCount ?? 0),
			reviewedEstimateTokens: Number(row.reviewedEstimateTokens ?? 0),
			reviewedEstimateMicros: Number(row.reviewedEstimateMicros ?? 0),
			sourceRetiredRowCount: Number(row.sourceRetiredRowCount ?? 0),
			pricedRowCount: Number(row.pricedRowCount ?? 0),
			unpricedRowCount: Number(row.unpricedRowCount ?? 0),
			unpricedTokens: Number(row.unpricedTokens ?? 0),
		}),
		estimatedCostUsd:
			Number(row.pricedRowCount ?? 0) > 0 &&
			Number(row.unpricedRowCount ?? 0) === 0
				? Number(row.knownSubtotalUsd ?? 0)
				: null,
		callCount: Number(row.callCount ?? 0),
	}));
}

// =============================================================================
// Ingestion-freshness probe (foundation for cost-ledger-dark alerting)
// =============================================================================

export interface CostLedgerFreshness {
	/** Newest gateway-log snapshot timestamp in the last 30d (ISO), or null. */
	maxSnapshotAt: string | null;
	/** Rows recorded in the last 24h — 0 while count30d>0 is the poison-pill. */
	count24h: number;
	/** Rows recorded in the last 30d — the "has this pipeline data at all" gate. */
	count30d: number;
}

/**
 * Ingestion-freshness probe for the cost ledger — NOT a spend query. The
 * gateway-cost ingestion job writes tedi_call_costs rows continuously (the
 * `default` gateway always carries managed AI-Search/embedding traffic), so a
 * stale MAX(snapshot_at) means the ingestion pipeline stalled — the failure
 * mode behind the 7-day cost blackout. Freshness is measured in ROW arrival,
 * never dollars: a quiet weekend and a dead ingester are indistinguishable on
 * spend but obvious on row age. Consumed by the platform-health digest.
 */
export async function getCostLedgerFreshness(
	db: DbClient,
	nowMs: number,
): Promise<CostLedgerFreshness> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const iso24h = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
	const iso30d = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
	const rows = await db
		.select({
			maxSnapshotAt: sql<string | null>`MAX(${tediCallCosts.snapshotAt})`,
			count24h: sql<number>`SUM(CASE WHEN ${tediCallCosts.snapshotAt} >= ${iso24h} THEN 1 ELSE 0 END)`,
			count30d: sql<number>`COUNT(*)`,
		})
		// The base table, not the effective-cost relation: freshness is row
		// arrival, and the relation's CTE made every probe scan the whole
		// ledger (271k rows per call on 7 Nov) before any filter applied.
		.from(tediCallCosts)
		.where(gte(tediCallCosts.snapshotAt, iso30d));
	const row = rows[0];
	return {
		maxSnapshotAt: row?.maxSnapshotAt ?? null,
		count24h: Number(row?.count24h ?? 0),
		count30d: Number(row?.count30d ?? 0),
	};
}

export interface RuntimeLedgerFreshness {
	/** Newest event created_at in the last 7d (ISO), or null if none. */
	maxCreatedAt: string | null;
	count1h: number;
	count24h: number;
	/** Rows in the last 7d — the "is this plane normally busy" gate. */
	count7d: number;
}

/**
 * Ingestion-freshness probe for `tedi_runtime_events` — the canonical, busiest
 * runtime/cognition write plane (every tedi turn, tool call, run, and skill
 * emits rows). If it goes fleet-wide dark, the entire observability + learning
 * stack silently vanishes and neither cost-ledger-dark nor cron-darkness would
 * catch it (different tables). Measured in ROW arrival, never dollars. The 7d
 * window (vs the cost ledger's 30d) matches this table's much higher volume and
 * rides idx_tedi_runtime_events_created. Consumed by the platform-health digest.
 */
export async function getRuntimeLedgerFreshness(
	db: DbClient,
	nowMs: number,
): Promise<RuntimeLedgerFreshness> {
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
	const iso1h = new Date(nowMs - 60 * 60 * 1000).toISOString();
	const iso24h = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
	const iso7d = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();
	const rows = await db
		.select({
			maxCreatedAt: sql<string | null>`MAX(${tediRuntimeEvents.createdAt})`,
			count1h: sql<number>`SUM(CASE WHEN ${tediRuntimeEvents.createdAt} >= ${iso1h} THEN 1 ELSE 0 END)`,
			count24h: sql<number>`SUM(CASE WHEN ${tediRuntimeEvents.createdAt} >= ${iso24h} THEN 1 ELSE 0 END)`,
			count7d: sql<number>`COUNT(*)`,
		})
		.from(tediRuntimeEvents)
		.where(gte(tediRuntimeEvents.createdAt, iso7d));
	const row = rows[0];
	return {
		maxCreatedAt: row?.maxCreatedAt ?? null,
		count1h: Number(row?.count1h ?? 0),
		count24h: Number(row?.count24h ?? 0),
		count7d: Number(row?.count7d ?? 0),
	};
}

// =============================================================================
// Spend-rate analytics (foundation for cost anomaly alerting)
// =============================================================================

export interface DailySpendModelBreakdown {
	reviewedEstimateRowCount: number;
	reviewedEstimateTokens: number;
	reviewedEstimateMicros: number;
	sourceRetiredRowCount: number;
	model: string;
	cost_usd: number | null;
	knownSubtotalUsd: number;
	unpricedCalls: number;
	calls: number;
}

export interface DailySpendRate {
	reviewedEstimateRowCount: number;
	reviewedEstimateTokens: number;
	reviewedEstimateMicros: number;
	sourceRetiredRowCount: number;
	/** ISO date (YYYY-MM-DD) the most recent lookback window covers */
	asOf: string;
	/** Sum of estimated_cost_usd over the last `lookbackDays` days */
	daily_usd: number | null;
	knownSubtotalUsd: number;
	unpricedCalls: number;
	baselineUnpricedCalls: number;
	/** Row count over the same window (proxy for "calls"; one row per snapshot delta) */
	daily_calls: number;
	/** Per-model breakdown over the same window */
	models: DailySpendModelBreakdown[];
	/** Trailing 7-day average daily cost (USD), excluding the lookback window */
	sevenDayAvgDailyUsd: number | null;
	/**
	 * Held-out value in the same window, reported BESIDE spend and never inside
	 * it. Excluding quarantined rows from the score is correct, but dropping
	 * them silently would hide the opposite failure: a spike in quarantine means
	 * ingestion or pricing broke, and a detector that just went quiet is the
	 * same blind spot in a new place. `daily_calls` still counts every row, so
	 * `quarantined_calls` is the share of it that could not be priced.
	 */
	quarantined_usd: number;
	quarantined_calls: number;
	/**
	 * Anomaly score:
	 *   - 1.0 if daily_usd > 3x trailing 7-day avg
	 *   - 0.5 if daily_usd > 2x trailing 7-day avg
	 *   - 0.0 otherwise
	 * 7-day average must be > 0 for the score to fire.
	 */
	anomaly_score: 0 | 0.5 | 1 | null;
}

/**
 * Compute daily spend rate + cheap anomaly score for a single tedi (or the
 * platform aggregate when `tediId` is null).
 *
 * NOT a full alerting pipeline — surfaces the data so cron can log
 * structured warnings (`tedi.cost.anomaly`) that can be grepped from
 * Worker logs.
 */
export async function getDailySpendRate(
	db: DbClient,
	tediId: string | null,
	lookbackDays = 1,
): Promise<DailySpendRate> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const now = new Date();
	const windowStart = new Date(
		now.getTime() - lookbackDays * 24 * 60 * 60 * 1000,
	);
	const baselineStart = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);

	const tediFilter = tediId ? [eq(tediCallCosts.tediId, tediId)] : [];

	// 1. Current window aggregate + per-model breakdown
	const windowRows = await db
		.select({
			reviewedEstimateRowCount: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN 1 ELSE 0 END),0)`,
			reviewedEstimateTokens: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN ${tediCallCosts.totalTokens} ELSE 0 END),0)`,
			reviewedEstimateMicros: sql<number>`COALESCE(SUM(${reviewedCostMicros}),0)`,
			sourceRetiredRowCount: sql<number>`COALESCE(SUM(${sourceRetiredProjection}),0)`,
			model: tediCallCosts.model,
			// Quarantined rows are NOT spend. The sibling reads in this same module
			// (`getCallCostTotals`, `getTediCallCostTotals`) already sum with this
			// exact filter; the anomaly detector summed unfiltered, so one module
			// disagreed with itself and alerting was the side that was wrong.
			unpricedCalls: sql<number>`SUM(CASE WHEN NOT ${effectiveCostKnown} THEN 1 ELSE 0 END)`,
			cost: sql<number>`COALESCE(SUM(CASE WHEN ${effectiveCostKnown} THEN ${effectiveCostUsd} ELSE 0 END), 0)`,
			quarantinedCost: sql<number>`COALESCE(SUM(CASE WHEN ${tediCallCosts.dataQuality} != 'ok' THEN ${tediCallCosts.estimatedCostUsd} ELSE 0 END), 0)`,
			calls: sql<number>`COUNT(*)`,
			quarantinedCalls: sql<number>`COALESCE(SUM(CASE WHEN ${tediCallCosts.dataQuality} != 'ok' THEN 1 ELSE 0 END), 0)`,
		})
		.from(effectiveCallCostsRelation(undefined, db))
		.where(
			and(
				...tediFilter,
				gte(tediCallCosts.snapshotAt, windowStart.toISOString()),
			),
		)
		.groupBy(tediCallCosts.model);

	let dailyUsd = 0;
	let unpricedCalls = 0;
	let dailyCalls = 0;
	let quarantinedUsd = 0;
	let quarantinedCalls = 0;
	const reviewed = {
		reviewedEstimateRowCount: 0,
		reviewedEstimateTokens: 0,
		reviewedEstimateMicros: 0,
		sourceRetiredRowCount: 0,
	};
	const models: DailySpendModelBreakdown[] = [];
	for (const row of windowRows) {
		for (const key of Object.keys(reviewed) as Array<keyof typeof reviewed>)
			reviewed[key] += Number(row[key]);
		const cost = Number(row.cost ?? 0);
		const calls = Number(row.calls ?? 0);
		dailyUsd += cost;
		dailyCalls += calls;
		unpricedCalls += Number(row.unpricedCalls ?? 0);
		quarantinedUsd += Number(row.quarantinedCost ?? 0);
		quarantinedCalls += Number(row.quarantinedCalls ?? 0);
		models.push({
			reviewedEstimateRowCount: Number(row.reviewedEstimateRowCount),
			reviewedEstimateTokens: Number(row.reviewedEstimateTokens),
			reviewedEstimateMicros: Number(row.reviewedEstimateMicros),
			sourceRetiredRowCount: Number(row.sourceRetiredRowCount),
			model: row.model,
			cost_usd: Number(row.unpricedCalls ?? 0) > 0 ? null : cost,
			knownSubtotalUsd: cost,
			unpricedCalls: Number(row.unpricedCalls ?? 0),
			calls,
		});
	}
	models.sort((a, b) => b.knownSubtotalUsd - a.knownSubtotalUsd);

	// 2. Baseline (last 7 days BEFORE the current window) for anomaly comparison
	const baselineRows = await db
		.select({
			// Same filter as the window above. A baseline that includes held-out
			// value is not comparable to a window that excludes it — the ratio
			// would move whenever the QUARANTINE RATE changed, with no change in
			// real spend, which is precisely a false anomaly.
			unpricedCalls: sql<number>`SUM(CASE WHEN NOT ${effectiveCostKnown} THEN 1 ELSE 0 END)`,
			cost: sql<number>`COALESCE(SUM(CASE WHEN ${effectiveCostKnown} THEN ${effectiveCostUsd} ELSE 0 END), 0)`,
		})
		.from(effectiveCallCostsRelation(undefined, db))
		.where(
			and(
				...tediFilter,
				gte(tediCallCosts.snapshotAt, baselineStart.toISOString()),
				lte(tediCallCosts.snapshotAt, windowStart.toISOString()),
			),
		);

	const baselineTotal = Number(baselineRows[0]?.cost ?? 0);
	const baselineUnpricedCalls = Number(baselineRows[0]?.unpricedCalls ?? 0);
	const sevenDayAvgDailyUsd =
		baselineUnpricedCalls > 0 ? null : baselineTotal / 7;

	// 3. Anomaly score — fire only if there is a meaningful baseline
	let anomaly_score: 0 | 0.5 | 1 | null =
		unpricedCalls > 0 || baselineUnpricedCalls > 0 ? null : 0;
	if (
		anomaly_score !== null &&
		sevenDayAvgDailyUsd !== null &&
		sevenDayAvgDailyUsd > 0.001
	) {
		if (dailyUsd > 3 * sevenDayAvgDailyUsd) anomaly_score = 1;
		else if (dailyUsd > 2 * sevenDayAvgDailyUsd) anomaly_score = 0.5;
	}

	return {
		asOf: now.toISOString().slice(0, 10),
		...reviewed,
		daily_usd: unpricedCalls > 0 ? null : dailyUsd,
		knownSubtotalUsd: dailyUsd,
		unpricedCalls,
		baselineUnpricedCalls,
		daily_calls: dailyCalls,
		models,
		sevenDayAvgDailyUsd,
		quarantined_usd: quarantinedUsd,
		quarantined_calls: quarantinedCalls,
		anomaly_score,
	};
}

// =============================================================================
// Organization-scoped compute posture (Tedix OS "Compute and Models" surface)
// =============================================================================

/**
 * Org-scoped ingestion freshness.
 *
 * Deliberately NOT `getCostLedgerFreshness`, which is platform-wide: a tenant
 * surface must not report another organization's ingestion as its own, and a
 * busy platform would mask a tenant whose rows stopped arriving. The org
 * predicate is the point of this function, not an optimization.
 */
export async function getOrgCostLedgerFreshness(
	db: DbClient,
	organizationId: string,
	nowMs: number,
): Promise<CostLedgerFreshness> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const iso24h = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
	const iso30d = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
	const rows = await db
		.select({
			maxSnapshotAt: sql<string | null>`MAX(${tediCallCosts.snapshotAt})`,
			count24h: sql<number>`SUM(CASE WHEN ${tediCallCosts.snapshotAt} >= ${iso24h} THEN 1 ELSE 0 END)`,
			count30d: sql<number>`COUNT(*)`,
		})
		.from(tediCallCosts)
		.where(
			and(
				eq(tediCallCosts.orgId, organizationId),
				gte(tediCallCosts.snapshotAt, iso30d),
			),
		);
	const row = rows[0];
	return {
		maxSnapshotAt: row?.maxSnapshotAt ?? null,
		count24h: Number(row?.count24h ?? 0),
		count30d: Number(row?.count30d ?? 0),
	};
}

/**
 * One raw provenance-discriminating group of the org's call-cost ledger.
 *
 * The classification itself deliberately does NOT happen in SQL. The contract
 * owns exactly one classifier (`ledgerRowProvenance` in
 * `@tedix/api-contract/schemas/cost-provenance`), and a second copy expressed
 * as a CASE expression would drift from it silently. So this returns the four
 * columns that discriminate — provider, data quality, whether a price landed,
 * whether tokens were spent — and the caller runs the one classifier over them.
 */
export interface OrgCallCostProvenanceGroup {
	provider: string | null;
	costBasis: TediCallCost["costBasis"];
	dataQuality: "ok" | "quarantined_no_pricing" | "quarantined_failed";
	sessionType: "tedi" | "tedi_observer" | "kernel" | "unattributed";
	/** 1 when an explicit stored amount exists, including zero. */
	hasCost: number;
	/** 1 when the row recorded any tokens. */
	hasTokens: number;
	rowCount: number;
	totalTokens: number;
	costUsd: number;
}

/**
 * Group the org's ledger over a window by everything provenance depends on.
 *
 * Cardinality is bounded by providers x 3 quality values x 4 session types x 4
 * boolean pairs, so this stays a small aggregate read rather than a row scan.
 * `org_id` is required: rows with a NULL organization (the only rows the
 * `require_org_id_for_attributed_calls` trigger lets through unattached) are
 * structurally invisible to this read, which is why the contract reports
 * unattributed cost as a floor and never as a total.
 */
export async function getOrgCallCostProvenanceGroups(
	db: DbClient,
	organizationId: string,
	fromIso: string,
	window?: { to: string; provider: string },
): Promise<OrgCallCostProvenanceGroup[]> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const hasCost = sql<number>`CASE WHEN ${tediCallCosts.estimatedCostUsd} IS NOT NULL AND ${tediCallCosts.estimatedCostUsd} >= 0 AND ${tediCallCosts.costBasis} != 'unknown' THEN 1 ELSE 0 END`;
	const hasTokens = sql<number>`CASE WHEN ${tediCallCosts.totalTokens} > 0 THEN 1 ELSE 0 END`;
	const rows = await db
		.select({
			provider: tediCallCosts.provider,
			costBasis: tediCallCosts.costBasis,
			dataQuality: tediCallCosts.dataQuality,
			sessionType: tediCallCosts.sessionType,
			hasCost,
			hasTokens,
			rowCount: sql<number>`COUNT(*)`,
			totalTokens: sql<number>`COALESCE(SUM(${tediCallCosts.totalTokens}), 0)`,
			costUsd: sql<number>`COALESCE(SUM(CASE WHEN ${hasCost} = 1 THEN ${tediCallCosts.estimatedCostUsd} ELSE 0 END), 0)`,
		})
		.from(effectiveCallCostsRelation(undefined, db))
		.where(
			and(
				eq(tediCallCosts.orgId, organizationId),
				gte(tediCallCosts.snapshotAt, fromIso),
				window
					? and(
							lt(tediCallCosts.snapshotAt, window.to),
							eq(tediCallCosts.provider, window.provider),
						)
					: undefined,
			),
		)
		.groupBy(
			tediCallCosts.provider,
			tediCallCosts.costBasis,
			tediCallCosts.dataQuality,
			tediCallCosts.sessionType,
			hasCost,
			hasTokens,
		);
	return rows.map((row) => ({
		provider: row.provider ?? null,
		costBasis: row.costBasis,
		dataQuality: row.dataQuality,
		sessionType: row.sessionType,
		hasCost: Number(row.hasCost ?? 0),
		hasTokens: Number(row.hasTokens ?? 0),
		rowCount: Number(row.rowCount ?? 0),
		totalTokens: Number(row.totalTokens ?? 0),
		costUsd: Number(row.costUsd ?? 0),
	}));
}
