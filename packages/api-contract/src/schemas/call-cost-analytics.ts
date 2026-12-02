/**
 * Shared Analytics Engine schema for `tedi_call_costs` mirror datapoints.
 *
 * The D1 ledger stays the exact billing record; every inserted row also emits
 * one Analytics Engine datapoint so platform-level cost views (spend-rate
 * dashboards and anomaly checks) aggregate here instead of scanning
 * `tedi_call_costs`. Points carry ingestion-time cost — reviewed provider cost
 * evidence is a billing settlement refinement and never rewrites a datapoint.
 *
 * Slot constants are the single source for both writers and readers; keep the
 * orders stable — positional AE queries break when slots move.
 */

/** blob1 discriminator shared by every call-cost datapoint. */
export const CALL_COST_ANALYTICS_EVENT = "call_cost";

export const CALL_COST_ANALYTICS_BLOB = {
	eventType: "blob1",
	provider: "blob2",
	model: "blob3",
	tediId: "blob4",
	dataQuality: "blob5",
	sessionType: "blob6",
} as const;

export const CALL_COST_ANALYTICS_DOUBLE = {
	/** `estimatedCostUsd` clamped non-negative; 0 when the call was unpriced. */
	costUsd: "double1",
	/** 1 when a non-negative cost was recorded at ingestion, else 0. */
	priced: "double2",
	inputTokens: "double3",
	outputTokens: "double4",
	totalTokens: "double5",
	// Appended token-detail tail — original five slots keep their positions.
	cacheReadTokens: "double6",
	cacheWriteTokens: "double7",
	reasoningTokens: "double8",
} as const;

export const CALL_COST_ANALYTICS_BLOB_ORDER = [
	"eventType",
	"provider",
	"model",
	"tediId",
	"dataQuality",
	"sessionType",
] as const;

export const CALL_COST_ANALYTICS_DOUBLE_ORDER = [
	"costUsd",
	"priced",
	"inputTokens",
	"outputTokens",
	"totalTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
	"reasoningTokens",
] as const;

/** Org attribution rides `index1` for cheap org-sharded scans. */
export const CALL_COST_ANALYTICS_INDEX = {
	organizationId: "index1",
} as const;

/**
 * Transport shape for one call-cost datapoint. Writers map their ledger row
 * onto this; the api-side sink and the `InternalEntrypoint` telemetry method
 * consume it directly.
 */
export interface CallCostAnalyticsEvent {
	provider?: string | null;
	model?: string | null;
	organizationId?: string | null;
	tediId?: string | null;
	sessionType?: string | null;
	dataQuality?: string | null;
	costUsd?: number | null;
	inputTokens?: number | null;
	outputTokens?: number | null;
	totalTokens?: number | null;
	cacheReadTokens?: number | null;
	cacheWriteTokens?: number | null;
	reasoningTokens?: number | null;
}

/**
 * Map a `tedi_call_costs` row (insert or select shape) onto the transport
 * event. Kept structural so both `NewTediCallCost` and `TediCallCost` fit
 * without this schema importing the db package.
 */
export function callCostAnalyticsEvent(row: {
	provider?: string | null;
	model?: string | null;
	orgId?: string | null;
	tediId?: string | null;
	sessionType?: string | null;
	dataQuality?: string | null;
	estimatedCostUsd?: number | null;
	inputTokens?: number | null;
	outputTokens?: number | null;
	totalTokens?: number | null;
	cacheReadTokens?: number | null;
	cacheWriteTokens?: number | null;
	reasoningTokens?: number | null;
}): CallCostAnalyticsEvent {
	return {
		provider: row.provider ?? null,
		model: row.model ?? null,
		organizationId: row.orgId ?? null,
		tediId: row.tediId ?? null,
		sessionType: row.sessionType ?? null,
		dataQuality: row.dataQuality ?? null,
		costUsd: row.estimatedCostUsd ?? null,
		inputTokens: row.inputTokens ?? null,
		outputTokens: row.outputTokens ?? null,
		totalTokens: row.totalTokens ?? null,
		cacheReadTokens: row.cacheReadTokens ?? null,
		cacheWriteTokens: row.cacheWriteTokens ?? null,
		reasoningTokens: row.reasoningTokens ?? null,
	};
}

function nonNegativeTokenCount(value: number | null | undefined): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: 0;
}

export function buildCallCostAnalyticsDataPoint(
	event: CallCostAnalyticsEvent,
): {
	blobs: string[];
	doubles: number[];
	indexes: string[];
} {
	const priced =
		typeof event.costUsd === "number" &&
		Number.isFinite(event.costUsd) &&
		event.costUsd >= 0;
	return {
		blobs: [
			CALL_COST_ANALYTICS_EVENT,
			event.provider ?? "",
			event.model ?? "",
			event.tediId ?? "",
			event.dataQuality ?? "",
			event.sessionType ?? "",
		],
		doubles: [
			priced ? (event.costUsd ?? 0) : 0,
			priced ? 1 : 0,
			nonNegativeTokenCount(event.inputTokens),
			nonNegativeTokenCount(event.outputTokens),
			nonNegativeTokenCount(event.totalTokens),
			nonNegativeTokenCount(event.cacheReadTokens),
			nonNegativeTokenCount(event.cacheWriteTokens),
			nonNegativeTokenCount(event.reasoningTokens),
		],
		indexes: [event.organizationId ?? "unattributed"],
	};
}
