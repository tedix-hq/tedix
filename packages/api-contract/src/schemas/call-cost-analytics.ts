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
	/**
	 * Ledger rows this point stands for. Analytics Engine accepts at most 250
	 * points per invocation, so writers merge rows with identical dimensions.
	 * Points written before this slot read 0 and count as one call.
	 */
	calls: "double9",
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
	"calls",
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
	/** Ledger rows merged into this event; absent means one. */
	calls?: number | null;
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

function isPriced(event: CallCostAnalyticsEvent): boolean {
	return (
		typeof event.costUsd === "number" &&
		Number.isFinite(event.costUsd) &&
		event.costUsd >= 0
	);
}

function callCount(event: CallCostAnalyticsEvent): number {
	return typeof event.calls === "number" &&
		Number.isFinite(event.calls) &&
		event.calls >= 1
		? event.calls
		: 1;
}

/**
 * Merge events whose blobs, index and priced flag match into one weighted
 * event. Costs, token counts and calls add up, so every aggregate reader sees
 * the same totals with far fewer points.
 */
export function mergeCallCostAnalyticsEvents(
	events: readonly CallCostAnalyticsEvent[],
): CallCostAnalyticsEvent[] {
	const merged = new Map<string, CallCostAnalyticsEvent>();
	for (const event of events) {
		const priced = isPriced(event);
		const key = JSON.stringify([
			event.provider ?? "",
			event.model ?? "",
			event.organizationId ?? "unattributed",
			event.tediId ?? "",
			event.dataQuality ?? "",
			event.sessionType ?? "",
			priced,
		]);
		const existing = merged.get(key);
		if (!existing) {
			merged.set(key, {
				provider: event.provider ?? null,
				model: event.model ?? null,
				organizationId: event.organizationId ?? null,
				tediId: event.tediId ?? null,
				sessionType: event.sessionType ?? null,
				dataQuality: event.dataQuality ?? null,
				costUsd: priced ? event.costUsd : null,
				inputTokens: nonNegativeTokenCount(event.inputTokens),
				outputTokens: nonNegativeTokenCount(event.outputTokens),
				totalTokens: nonNegativeTokenCount(event.totalTokens),
				cacheReadTokens: nonNegativeTokenCount(event.cacheReadTokens),
				cacheWriteTokens: nonNegativeTokenCount(event.cacheWriteTokens),
				reasoningTokens: nonNegativeTokenCount(event.reasoningTokens),
				calls: callCount(event),
			});
			continue;
		}
		if (priced) existing.costUsd = (existing.costUsd ?? 0) + event.costUsd!;
		existing.inputTokens! += nonNegativeTokenCount(event.inputTokens);
		existing.outputTokens! += nonNegativeTokenCount(event.outputTokens);
		existing.totalTokens! += nonNegativeTokenCount(event.totalTokens);
		existing.cacheReadTokens! += nonNegativeTokenCount(event.cacheReadTokens);
		existing.cacheWriteTokens! += nonNegativeTokenCount(event.cacheWriteTokens);
		existing.reasoningTokens! += nonNegativeTokenCount(event.reasoningTokens);
		existing.calls! += callCount(event);
	}
	return [...merged.values()];
}

export function buildCallCostAnalyticsDataPoint(
	event: CallCostAnalyticsEvent,
): {
	blobs: string[];
	doubles: number[];
	indexes: string[];
} {
	const priced = isPriced(event);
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
			callCount(event),
		],
		indexes: [event.organizationId ?? "unattributed"],
	};
}
