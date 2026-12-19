/**
 * Promote recurring rationale patterns into compiled memory directives.
 * Runtime code owns model calls and persistence; this module provides the
 * promotion policy, diagnostics, provenance and template-based fallback.
 */

import {
	clusterByPattern,
	filterCompleted,
	type RationalePattern,
	type RationaleRecordInput,
} from "./rationale-patterns.js";

export interface CompiledDirective {
	/** "always" | "never" | "prefer" */
	strength: "always" | "never" | "prefer";
	/** The compiled instruction */
	directive: string;
	/** Category from rationale records */
	category: string;
	/** How many rationale records support this directive */
	evidenceCount: number;
	/** Success/failure ratio */
	successRate: number;
	/** When this directive was last compiled */
	compiledAt: string;
	/** IDs of rationale records that produced this directive */
	rationaleIds: string[];
	/** Truncated SHA-256 hash of sorted rationaleIds for change detection */
	provenanceHash: string;
	/** ISO timestamp of last time this directive matched an observation (null = never matched) */
	lastMatchedAt: string | null;
}

export const PROMOTION_THRESHOLD = 3;
/**
 * All-failure clusters (which classify as "never") need MORE evidence than
 * positive/mixed ones before they compile into a directive. A "never" directive
 * tells the agent to STOP doing something — if it is wrong it removes a
 * capability (e.g. a spurious "never cancel orders" learned from failed tasks
 * that failed for unrelated reasons), so the downside is asymmetric. Requiring a
 * higher bar makes accidental capability-suppression far less likely. "always" /
 * "prefer" keep the normal {@link PROMOTION_THRESHOLD}.
 */
export const NEVER_PROMOTION_THRESHOLD = 5;
export const MAX_CONTRASTIVE_ENRICHMENTS = 3;

/**
 * Classify a pattern's directive strength based on success/failure counts.
 * - All-success with >= PROMOTION_THRESHOLD → "always"
 * - All-failure with >= PROMOTION_THRESHOLD → "never"
 * - Mixed (or below threshold for the pure ones) → "prefer"
 */
export function classifyDirective(
	successCount: number,
	failureCount: number,
): CompiledDirective["strength"] {
	if (failureCount === 0 && successCount >= PROMOTION_THRESHOLD)
		return "always";
	if (successCount === 0 && failureCount >= PROMOTION_THRESHOLD) return "never";
	return "prefer";
}

// =============================================================================
// Diagnostic gap analysis
// =============================================================================

export type DirectiveGapReason =
	/** No rationale records exist at all. */
	| "no_records"
	/** Fewer completed (success|failure) records than PROMOTION_THRESHOLD. */
	| "insufficient_completed"
	/** Enough completed records but every cluster is a singleton (nothing clusters). */
	| "singleton_clusters"
	/** Clusters exist but none meet the promotion gate threshold. */
	| "below_threshold"
	/** At least one cluster would be promoted — compilation should succeed. */
	| "ok";

export interface DirectiveGapDiagnosis {
	totalRecords: number;
	completedRecords: number;
	clusters: number;
	singletonClusters: number;
	promotedClusters: number;
	reason: DirectiveGapReason;
}

/**
 * Explain why `compileDirectives` would return zero directives for a given
 * rationale corpus.
 *
 * Pure and cheap — no LLM, no HTTP.  Run it wherever you can supply the raw
 * `records` array (e.g. the `onCompileDirectives` alarm, a brain-audit
 * endpoint, or a diagnostic tool) to get a structured reason rather than a
 * silent empty result.
 *
 * Returns `reason: "ok"` when at least one cluster meets the promotion gate
 * — i.e. when `compileDirectives` should produce at least one directive.
 */
export function diagnoseDirectiveGap(
	records: RationaleRecordInput[],
): DirectiveGapDiagnosis {
	const totalRecords = records.length;

	if (totalRecords === 0) {
		return {
			totalRecords: 0,
			completedRecords: 0,
			clusters: 0,
			singletonClusters: 0,
			promotedClusters: 0,
			reason: "no_records",
		};
	}

	const completed = filterCompleted(records);
	const completedRecords = completed.length;

	if (completedRecords < PROMOTION_THRESHOLD) {
		return {
			totalRecords,
			completedRecords,
			clusters: 0,
			singletonClusters: 0,
			promotedClusters: 0,
			reason: "insufficient_completed",
		};
	}

	const patterns = clusterByPattern(completed);
	const clusters = patterns.length;
	const singletonClusters = patterns.filter(
		(p) => p.successCount + p.failureCount === 1,
	).length;
	const promoted = applyPromotionGate(patterns);
	const promotedClusters = promoted.length;

	if (clusters > 0 && clusters === singletonClusters) {
		return {
			totalRecords,
			completedRecords,
			clusters,
			singletonClusters,
			promotedClusters: 0,
			reason: "singleton_clusters",
		};
	}

	if (promotedClusters === 0) {
		return {
			totalRecords,
			completedRecords,
			clusters,
			singletonClusters,
			promotedClusters: 0,
			reason: "below_threshold",
		};
	}

	return {
		totalRecords,
		completedRecords,
		clusters,
		singletonClusters,
		promotedClusters,
		reason: "ok",
	};
}

/**
 * Keep only patterns that meet the promotion threshold. Positive/mixed patterns
 * need {@link PROMOTION_THRESHOLD} total records; all-failure patterns (which
 * would compile into a riskier "never" directive) need the higher
 * {@link NEVER_PROMOTION_THRESHOLD} — see that constant for the rationale.
 */
export function applyPromotionGate(
	patterns: RationalePattern[],
): RationalePattern[] {
	return patterns.filter((p) => {
		const total = p.successCount + p.failureCount;
		const bar =
			p.successCount === 0 ? NEVER_PROMOTION_THRESHOLD : PROMOTION_THRESHOLD;
		return total >= bar;
	});
}

/**
 * Compute a truncated SHA-256 hash of sorted rationale record IDs.
 * Uses Web Crypto (`globalThis.crypto.subtle`) so it works in Workers,
 * Node ≥20, and the browser without a Node-specific import.
 */
export async function computeProvenanceHash(ids: string[]): Promise<string> {
	const sorted = [...ids].sort().join(",");
	const data = new TextEncoder().encode(sorted);
	const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto
		?.subtle;
	if (!subtle) {
		// Last-resort fallback: a stable but weak hash. Runtimes targeting
		// production should always have Web Crypto available.
		let h = 0;
		for (let i = 0; i < sorted.length; i++) {
			h = (h * 31 + sorted.charCodeAt(i)) | 0;
		}
		return (h >>> 0).toString(16).padStart(16, "0").slice(0, 16);
	}
	const buf = await subtle.digest("SHA-256", data);
	const bytes = new Uint8Array(buf);
	let hex = "";
	for (let i = 0; i < bytes.length; i++) {
		hex += bytes[i]!.toString(16).padStart(2, "0");
	}
	return hex.slice(0, 16);
}

/**
 * Fallback compilation without LLM — simple template-based.
 * Produces a CompiledDirective per pattern using a verb prefix.
 */
export async function fallbackCompile(
	patterns: RationalePattern[],
	now: string = new Date().toISOString(),
): Promise<CompiledDirective[]> {
	const out: CompiledDirective[] = [];
	for (const p of patterns) {
		const total = p.successCount + p.failureCount;
		const rate = total > 0 ? p.successCount / total : 0;
		const strength = classifyDirective(p.successCount, p.failureCount);
		const verb =
			strength === "always"
				? "Always"
				: strength === "never"
					? "Never"
					: "Prefer to";
		const action = p.records[0]?.action || p.action;
		const directive = `${verb}: ${action.charAt(0).toLowerCase() + action.slice(1)}`;
		const provenanceHash = await computeProvenanceHash(p.recordIds);
		out.push({
			strength,
			directive,
			category: p.category,
			evidenceCount: p.records.length,
			successRate: rate,
			compiledAt: now,
			rationaleIds: p.recordIds,
			provenanceHash,
			lastMatchedAt: null,
		});
	}
	return out;
}
