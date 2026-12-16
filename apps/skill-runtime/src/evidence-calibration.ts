/**
 * Judge calibration — split from `evidence-core.ts`. Pure logic; the network
 * side lives in `evidence.ts`.
 */

import * as z from "zod";
import {
	type EvidenceReason,
	type EvidenceStatus,
	type JudgeRecovery,
	type JudgeStats,
	PASSAGE_WINDOW_CHARS,
} from "./evidence-core";
import type {
	EntailmentJudgeItem,
	ResolvedEntailment,
} from "./evidence-entailment";

// ---------------------------------------------------------------------------
// Judge calibration — measuring the DEPLOYED judge, not re-implementing it.
//
// `calibrate()` runs the same production pipeline (`createMcpJudge` →
// `runEntailmentJudge`, blind sessions, batching, retries, span repair, span
// verification) over caller-supplied FIXED passages. No scraping: calibration
// must not depend on live pages — the gold labels were assigned per passage,
// so the fixed passage is the unit under test.
// ---------------------------------------------------------------------------

/**
 * Calibration batch bounds. Thirty items is a full gold set in one call while
 * keeping the judge traffic (≤4 per batch → ≤8 batches plus recovery) inside
 * one workflow step; the passage cap covers a {@link PASSAGE_WINDOW_CHARS}
 * window with generous headroom without letting a caller ship whole documents
 * through the judge path.
 */
export const CALIBRATION_MAX_ITEMS = 30;
export const CALIBRATION_PASSAGE_MAX_CHARS = 4_000;

/**
 * Calibration items as supplied by the caller. Ids must be unique — verdicts
 * are keyed by id, so a duplicate would silently share (and overwrite) a
 * sibling's verdict instead of being measured on its own.
 */
export const CalibrationItemsSchema = z
	.array(
		z.object({
			id: z.string().min(1).max(200),
			claim: z.string().min(1).max(2_000),
			passage: z.string().min(1).max(CALIBRATION_PASSAGE_MAX_CHARS),
		}),
	)
	.min(1)
	.max(CALIBRATION_MAX_ITEMS)
	.refine(
		(items) => new Set(items.map((item) => item.id)).size === items.length,
		{ message: "calibration item ids must be unique" },
	);

export interface CalibrationItemResult {
	id: string;
	/** The judge's RAW label — what it said, before the span check. Null when
	 *  the judge never produced a verdict for this item. */
	label: string | null;
	/** The POST-span-check status — what `verify()` would have recorded. */
	status: EvidenceStatus;
	reason: EvidenceReason;
	spanVerified: boolean;
	span: string | null;
	recovery: JudgeRecovery | null;
}

export interface CalibrationSummary {
	schemaVersion: number;
	items: CalibrationItemResult[];
	stats: JudgeStats;
	/** Which prompt contract was measured. */
	promptVersion: string;
	/** Judge identity — who was measured. */
	judge: string;
}

/**
 * Fold judge verdicts back onto the calibration items, in input order. Pure —
 * the resolution (label → status, span check, downgrade of fabricated spans)
 * already happened inside `runEntailmentJudge` via the same
 * `resolveEntailmentLabel`/`verifyJudgeSpan` path production verdicts take, so
 * calibration measures exactly the pipeline that ships. An item the judge
 * never answered is reported the way `verify()` would report it:
 * `unsupported` / `entailment_unavailable`.
 */
export function buildCalibrationResults(
	items: EntailmentJudgeItem[],
	verdicts: Map<string, ResolvedEntailment>,
): CalibrationItemResult[] {
	return items.map((item) => {
		const verdict = verdicts.get(item.id);
		if (!verdict) {
			return {
				id: item.id,
				label: null,
				status: "unsupported" as const,
				reason: "entailment_unavailable" as const,
				spanVerified: false,
				span: null,
				recovery: null,
			};
		}
		return {
			id: item.id,
			label: verdict.label,
			status: verdict.status,
			reason: verdict.reason,
			spanVerified: verdict.spanVerified,
			span: verdict.span ?? null,
			recovery: verdict.recovery,
		};
	});
}
