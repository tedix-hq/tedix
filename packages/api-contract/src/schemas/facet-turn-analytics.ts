// Console `[conversation-facet]`/`[judge-facet]`/`[dangling-turn]` lines are
// request-context logs that Workers Logs samples away under load — these
// datapoints are the queryable record. Facet latency describes completed/error call wall time and
// dangling-turn describes a trailing cached user row; neither proves a missing
// canonical run terminal. Reading notes + example SQL: apps/tedi-runtime/README.

/**
 * Stable non-cryptographic label hash (FNV-1a 32-bit, hex) for
 * high-cardinality or content-bearing labels (facet names embed session
 * keys). Deterministic so a label can still be grouped/joined across
 * datapoints without shipping the raw value into AE blobs.
 */
export function hashAnalyticsLabel(value: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < value.length; i++) {
		hash ^= value.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

export const FACET_TURN_ANALYTICS_BLOB_ORDER = [
	"facet_turn",
	"surface",
	"tediId",
	"outcome",
	"errorClass",
	"facetNameHash",
] as const;
export const FACET_TURN_ANALYTICS_DOUBLE_ORDER = [
	"turnMs",
	"totalMs",
	"firstFacetTurn",
	"turnCount",
] as const;

export interface FacetTurnAnalyticsDataPointEvent {
	/** Which migrated chat surface ran the turn. */
	surface: "mcp" | "sse" | "email" | "judge";
	tediId?: string;
	outcome: "complete" | "error";
	/** Error constructor name only — never the message (may carry content). */
	errorClass?: string;
	/** Hash of the facet name (sanitized session key) via hashAnalyticsLabel. */
	facetNameHash?: string;
	/** Facet-reported model-turn duration. */
	turnMs?: number;
	/** Parent-observed wall time incl. facet spawn + RPC + full tool/model work. */
	totalMs?: number;
	/** True when this was the conversation's first facet turn (spawn/hydration). */
	firstFacetTurn?: boolean;
	turnCount?: number;
}
export function buildFacetTurnAnalyticsDataPoint(
	event: FacetTurnAnalyticsDataPointEvent,
): { blobs: string[]; doubles: number[]; indexes: string[] } {
	return {
		blobs: [
			"facet_turn",
			event.surface,
			event.tediId || "",
			event.outcome,
			event.errorClass || "",
			event.facetNameHash || "",
		],
		doubles: [
			event.turnMs || 0,
			event.totalMs || 0,
			event.firstFacetTurn ? 1 : 0,
			event.turnCount || 0,
		],
		indexes: [event.tediId || "unknown"],
	};
}

export const DANGLING_TURN_ANALYTICS_BLOB_ORDER = [
	"dangling_turn",
	"surface",
	"tediId",
	"sessionKeyHash",
] as const;
export const DANGLING_TURN_ANALYTICS_DOUBLE_ORDER = ["ageMs"] as const;

export interface DanglingTurnAnalyticsDataPointEvent {
	/** Surface whose incoming turn observed the dangling prior user turn. */
	surface: string;
	tediId?: string;
	/** Hash of the session key via hashAnalyticsLabel. */
	sessionKeyHash?: string;
	ageMs?: number;
}
export function buildDanglingTurnAnalyticsDataPoint(
	event: DanglingTurnAnalyticsDataPointEvent,
): { blobs: string[]; doubles: number[]; indexes: string[] } {
	return {
		blobs: [
			"dangling_turn",
			event.surface,
			event.tediId || "",
			event.sessionKeyHash || "",
		],
		doubles: [event.ageMs || 0],
		indexes: [event.tediId || "unknown"],
	};
}
