/**
 * Grounding judge — the span check, sealed verdict and entailment judge ladder.
 * Pure logic split from `evidence-core.ts`; see there for the verification
 * ladder these functions implement.
 */

import {
	ENTAILMENT_BATCH_SIZE,
	type EvidenceReason,
	type EvidenceStatus,
	exactQuoteMatch,
	JUDGE_SPAN_MAX_CHARS,
	type JudgeRecovery,
	type JudgeStats,
	MIN_EXACT_QUOTE_CHARS,
	normalizeEvidenceText,
} from "./evidence-core";

export type JudgeSpanCheck =
	| { ok: true; span: string }
	| {
			ok: false;
			reason: "judge_span_missing" | "judge_span_unverified";
			span: string | null;
	  };

/**
 * The anti-hallucination control.
 *
 * Apply to the judge exactly what we apply to the tedi's own citations: make it
 * quote. An `attributable` verdict must come with the verbatim sentence(s) from
 * the passage that state the claim, and that span is checked with the same
 * normalization and the same length floor a stage-1 quote is checked with. The
 * judge is the same model that wrote the claim, so a bare label plus a twelve
 * word reason is an assertion, not a proof — nothing stops it from blessing a
 * passage that never said the thing. A string match does.
 *
 * A judge that cannot copy a real sentence out of the passage in front of it has
 * proven nothing, and its verdict is discarded. Fabricating a span that survives
 * this check requires reproducing text that is actually in the passage — at
 * which point the claim is, in fact, supported.
 */
export function verifyJudgeSpan(
	passage: string,
	span: string | null | undefined,
): JudgeSpanCheck {
	if (typeof span !== "string" || !span.trim()) {
		return { ok: false, reason: "judge_span_missing", span: null };
	}
	const bounded = span.slice(0, JUDGE_SPAN_MAX_CHARS).trim();
	// Same floor as stage 1: a needle this short hits by accident, and an
	// accidental hit is exactly the fabricated citation we are trying to catch.
	if (normalizeEvidenceText(bounded).length < MIN_EXACT_QUOTE_CHARS) {
		return { ok: false, reason: "judge_span_unverified", span: bounded };
	}
	// The span must occur in the passage the judge was actually shown — not in
	// the page, not in the corpus, not in the model's memory of the page.
	if (!exactQuoteMatch(passage, bounded)) {
		return { ok: false, reason: "judge_span_unverified", span: bounded };
	}
	return { ok: true, span: bounded };
}

/**
 * One parsed verdict as it enters the sealed judge exchange, span check
 * included. This is the row a reviewer reads to watch a judge overreach and
 * get caught — so it must mirror {@link resolveEntailmentLabel}: only an
 * `attributable` label owes a span, and only that label is checked. A refusal
 * used to be stamped `spanVerified: false` plus
 * `spanRejection: "judge_span_missing"` here, which made every honest
 * `extrapolatory` read like a judge caught fabricating. `spanVerified: null`
 * means "no check applied", not "failed".
 */
export function sealedVerdict(
	verdict: EntailmentVerdict,
	items: EntailmentJudgeItem[],
): Record<string, unknown> {
	const item = items.find((candidate) => candidate.id === verdict.id);
	const attributable =
		typeof verdict.label === "string" &&
		verdict.label.trim().toLowerCase() === "attributable";
	const check =
		item && attributable ? verifyJudgeSpan(item.passage, verdict.span) : null;
	return {
		id: verdict.id,
		label: verdict.label,
		...(verdict.reason ? { reason: verdict.reason } : {}),
		span: check?.span ?? null,
		spanVerified: check ? check.ok : null,
		...(check && !check.ok ? { spanRejection: check.reason } : {}),
	};
}

export interface EntailmentJudgeItem {
	id: string;
	claim: string;
	passage: string;
}

export interface EntailmentVerdict {
	id: string;
	label: string;
	reason?: string;
	/**
	 * Verbatim sentence(s) copied from this item's passage. Mandatory for
	 * `attributable` — see {@link verifyJudgeSpan}. A refusal
	 * (`extrapolatory` / `contradictory`) needs no evidence and carries none.
	 */
	span?: string;
}

/**
 * What one judge CALL returned. The bare array stays legal (a judge that has no
 * provenance to report, e.g. a test stub); the object form lets the real judge
 * hand back what decided the verdict — which prompt, hashed, and where the raw
 * exchange was sealed — so the verdict is replayable rather than merely stated.
 */
export interface EntailmentJudgeResult {
	verdicts: EntailmentVerdict[] | null;
	promptVersion?: string;
	promptHash?: string;
	exchangePath?: string;
}

/**
 * A judge returns verdicts for the items it was given. Returning `null`, a
 * short array, or an unrecognized label are all expected failure modes — the
 * ladder below recovers what it can and under-counts the rest.
 */
export type EntailmentJudge = (
	items: EntailmentJudgeItem[],
) => Promise<EntailmentVerdict[] | EntailmentJudgeResult | null>;

/** Provenance of the call a verdict came out of. */
export interface JudgeProvenance {
	promptVersion?: string;
	promptHash?: string;
	exchangePath?: string;
}

export interface ResolvedEntailment extends JudgeProvenance {
	status: EvidenceStatus;
	reason: EvidenceReason;
	label: string;
	judgeReason?: string;
	recovery: JudgeRecovery;
	/** The judge's span, kept only when it was verified against the passage. */
	span?: string;
	/** True only when an `attributable` label came with a span that checks out. */
	spanVerified: boolean;
}

/**
 * Bump this WHENEVER {@link buildJudgePrompt} changes — the string below is a
 * contract with the judge, and a verdict is only replayable if the run records
 * which version of that contract produced it. A silently edited prompt with a
 * stale version makes every sealed verdict unfalsifiable.
 */
export const JUDGE_PROMPT_VERSION = "v2-span";

/**
 * The judge's instructions. One claim, one passage, a three-way label — and, for
 * `attributable`, the sentence it is pointing at. The span demand is the load
 * bearing part: it turns "trust the judge" into "check the judge", because a
 * span is verified by string match ({@link verifyJudgeSpan}) before the verdict
 * is allowed to ground anything.
 */
const JUDGE_INSTRUCTIONS = [
	"You are a strict citation auditor. For each item you are given ONE claim and ONE passage taken from the exact page that item cites.",
	"Decide whether THAT passage supports THAT claim. Judge only against the passage shown for that item — never against another item's passage or your own knowledge.",
	"",
	"Labels:",
	'- "attributable": the passage states or directly supports the claim, including a paraphrase of it.',
	'- "contradictory": the passage states the opposite of the claim.',
	'- "extrapolatory": the passage is related but does not actually state the claim. This includes the case where the passage mentions the effect and separately mentions a possible cause but never links them. USE THIS WHENEVER YOU ARE NOT SURE.',
	"",
	'A causal claim ("X rose BECAUSE of Y") is only "attributable" if the passage itself asserts the causal link. A passage that reports X and separately mentions Y is "extrapolatory".',
	"",
	'EVIDENCE RULE — for "attributable" you MUST also return "span": the sentence or sentences FROM THAT ITEM\'S PASSAGE that state the claim.',
	"- Copy the span CHARACTER FOR CHARACTER out of the passage. Do not paraphrase it, translate it, summarize it, shorten it, or repair its punctuation.",
	"- The span must be a contiguous run of text that appears in the passage. Quote whole sentences.",
	`- The span is checked against the passage by exact string match. A span that does not appear in the passage is treated as fabricated and the "attributable" verdict is THROWN OUT, so do not invent one. Spans shorter than ${MIN_EXACT_QUOTE_CHARS} characters are rejected.`,
	'- If no sentence in the passage states the claim, you cannot produce a span — that means the label is not "attributable". Use "extrapolatory".',
	'- "extrapolatory" and "contradictory" need no span: return an empty string.',
	"",
	'Reply with strict JSON only: {"verdicts":[{"id":"<id>","label":"attributable|extrapolatory|contradictory","span":"<verbatim sentence(s) from this item\'s PASSAGE, or empty string>","reason":"<12 words max>"}]}',
	"Return exactly one verdict per item id.",
	"",
].join("\n");

/**
 * The exact prompt one judge call sends. Pure — the sealed exchange records its
 * hash, so the input to any verdict can be reconstructed and re-run.
 */
export function buildJudgePrompt(items: EntailmentJudgeItem[]): string {
	return [
		JUDGE_INSTRUCTIONS,
		...items.map((item) =>
			[
				`--- ITEM ${item.id} ---`,
				`CLAIM: ${item.claim}`,
				`PASSAGE: ${item.passage}`,
			].join("\n"),
		),
	].join("\n");
}

/**
 * Map one judge label to a Tedix status. Conservative by construction:
 *
 *  - only an explicit `attributable` WITH A VERIFIED SPAN grounds a claim;
 *  - `unsure` and anything the judge hedges is `extrapolatory`;
 *  - a label we do not recognize is `unsupported` — an unparseable verdict is
 *    not evidence, and guessing here is exactly how ungrounded claims ship.
 *
 * `passage` is the text the judge was shown for this item, and it is what an
 * `attributable` span is checked against. It defaults to empty, which fails the
 * check: a caller that cannot say what the judge read cannot be told the judge
 * was right.
 */
export function resolveEntailmentLabel(
	verdict: EntailmentVerdict | undefined | null,
	recovery: JudgeRecovery = "batch",
	passage = "",
): ResolvedEntailment | null {
	if (!verdict || typeof verdict.label !== "string") return null;
	const label = verdict.label.trim().toLowerCase();
	const judgeReason =
		typeof verdict.reason === "string"
			? verdict.reason.slice(0, 400)
			: undefined;
	const base = { label, judgeReason, recovery };
	if (label === "attributable") {
		const span = verifyJudgeSpan(passage, verdict.span);
		if (!span.ok) {
			// The judge asserted support and could not point at it. Downgrade — an
			// unbacked "attributable" is worth exactly as much as no verdict, and
			// treating it as grounding is how a biased judge launders a claim.
			return {
				...base,
				status: "unsupported",
				reason: span.reason,
				spanVerified: false,
				...(span.span ? { span: span.span } : {}),
			};
		}
		return {
			...base,
			status: "attributable",
			reason: "entailment_supported",
			span: span.span,
			spanVerified: true,
		};
	}
	// Refusals need no evidence: a judge that declines to attribute is not
	// claiming anything that has to be checked.
	if (label === "contradictory") {
		return {
			...base,
			status: "contradictory",
			reason: "entailment_contradictory",
			spanVerified: false,
		};
	}
	if (label === "extrapolatory" || label === "unsure" || label === "unclear") {
		return {
			...base,
			status: "extrapolatory",
			reason: "entailment_extrapolatory",
			spanVerified: false,
		};
	}
	// A label we do not recognize is not a verdict. Refusing to guess here is
	// what keeps a garbled judge response from minting a grounded claim.
	return {
		...base,
		status: "unsupported",
		reason: "entailment_unparseable",
		spanVerified: false,
	};
}

/** Accept both judge shapes: a bare verdict array, or a result with provenance. */
function normalizeJudgeResult(
	result: EntailmentVerdict[] | EntailmentJudgeResult | null,
): EntailmentJudgeResult {
	if (Array.isArray(result)) return { verdicts: result };
	if (!result || typeof result !== "object") return { verdicts: null };
	return result;
}

function indexVerdicts(
	result: EntailmentJudgeResult,
	wanted: Map<string, EntailmentJudgeItem>,
	recovery: JudgeRecovery,
): Map<string, ResolvedEntailment> {
	const out = new Map<string, ResolvedEntailment>();
	const { verdicts, ...provenance } = result;
	if (!Array.isArray(verdicts)) return out;
	for (const verdict of verdicts) {
		if (!verdict || typeof verdict.id !== "string") continue;
		const item = wanted.get(verdict.id);
		if (!item || out.has(verdict.id)) continue;
		// Checked against the passage this item was judged on — never a sibling's.
		const resolved = resolveEntailmentLabel(verdict, recovery, item.passage);
		if (resolved) out.set(verdict.id, { ...resolved, ...provenance });
	}
	return out;
}

async function judgeBatch(
	judge: EntailmentJudge,
	items: EntailmentJudgeItem[],
	recovery: JudgeRecovery,
): Promise<Map<string, ResolvedEntailment>> {
	const wanted = new Map(items.map((item) => [item.id, item]));
	try {
		return indexVerdicts(
			normalizeJudgeResult(await judge(items)),
			wanted,
			recovery,
		);
	} catch {
		// A throwing judge is a missing verdict, not a failed run.
		return new Map();
	}
}

/**
 * Stage 2 with the reliability ladder the prototype lacked.
 *
 * The prototype issued one batched judge call per subject and dropped every
 * item the response happened to omit (`entailment_unavailable`), losing real
 * evidence and silently under-reporting grounding. Three changes fix it:
 *
 *  1. batches of at most {@link ENTAILMENT_BATCH_SIZE};
 *  2. One retry of the items a batch failed to answer;
 *  3. a final per-item call for anything still missing.
 *
 * Whatever survives all three is `unsupported` / `entailment_unavailable` —
 * grounding is under-counted, never over-counted.
 *
 * The ladder recovers missing verdicts only. A verdict that came back and failed
 * its span check is a verdict: it stands as `unsupported` and is never re-asked.
 * Retrying it would be rolling the dice until the judge produces a span that
 * happens to pass — the opposite of a check.
 */
export async function runEntailmentJudge(
	items: EntailmentJudgeItem[],
	judge: EntailmentJudge | null,
	batchSize: number = ENTAILMENT_BATCH_SIZE,
): Promise<{ verdicts: Map<string, ResolvedEntailment>; stats: JudgeStats }> {
	const stats: JudgeStats = {
		requested: items.length,
		resolved: 0,
		recoveredByRetry: 0,
		recoveredByItemFallback: 0,
		unavailable: 0,
		spanRejected: 0,
		spanRepaired: 0,
	};
	const verdicts = new Map<string, ResolvedEntailment>();
	if (items.length === 0) return { verdicts, stats };
	if (!judge) {
		stats.unavailable = items.length;
		return { verdicts, stats };
	}

	const size = Math.max(1, Math.min(batchSize, ENTAILMENT_BATCH_SIZE));
	for (let start = 0; start < items.length; start += size) {
		const batch = items.slice(start, start + size);
		const first = await judgeBatch(judge, batch, "batch");
		for (const [id, resolved] of first) verdicts.set(id, resolved);

		// One retry for whatever the batch failed to answer.
		const missing = batch.filter((item) => !verdicts.has(item.id));
		if (missing.length > 0) {
			const retried = await judgeBatch(judge, missing, "retry");
			for (const [id, resolved] of retried) {
				verdicts.set(id, resolved);
				stats.recoveredByRetry++;
			}
		}

		// Per-item fallback for anything the retry still missed. One item per call
		// removes every batching failure mode (truncation, id mismatch, drift).
		for (const item of batch) {
			if (verdicts.has(item.id)) continue;
			const single = await judgeBatch(judge, [item], "item_fallback");
			const resolved = single.get(item.id);
			if (resolved) {
				verdicts.set(item.id, resolved);
				stats.recoveredByItemFallback++;
			}
		}

		// Span repair — one re-ask, and only for a missing span.
		//
		// This rung exists because of a measured failure, not a theory: on the
		// calibration set the judge labelled correctly but simply dropped the
		// `span` field on 13/19 items, so every attributable verdict was discarded
		// and grounding collapsed to exact-match-only. That is non-compliance with
		// the reply FORMAT, and repairing a format is legitimate.
		//
		// The distinction that must never blur: we re-ask when a span is missing
		// (`judge_span_missing`). We never re-ask when a span was PRESENT and did
		// not match the passage (`judge_span_unverified`) — that verdict is a
		// fabrication we caught, and re-rolling until the judge produces a span
		// that passes is shopping for a verdict, which is the exact opposite of a
		// check. A fabricated span stays dead.
		const spanless = batch.filter((item) => {
			const verdict = verdicts.get(item.id);
			return (
				verdict?.label === "attributable" &&
				!verdict.spanVerified &&
				verdict.reason === "judge_span_missing"
			);
		});
		if (spanless.length > 0) {
			const repaired = await judgeBatch(judge, spanless, "retry");
			for (const [id, resolved] of repaired) {
				// Only accept the re-ask if it actually produced a verified span AND
				// still says attributable. A judge that changes its mind on the re-ask
				// keeps its (weaker) new answer; it never gets upgraded by retrying.
				const previous = verdicts.get(id);
				if (resolved.label === "attributable" && resolved.spanVerified) {
					verdicts.set(id, { ...resolved, recovery: "span_repair" });
					stats.spanRepaired++;
				} else if (previous && resolved.label !== "attributable") {
					verdicts.set(id, resolved);
				}
			}
		}
	}

	stats.resolved = verdicts.size;
	stats.unavailable = items.length - verdicts.size;
	stats.spanRejected = [...verdicts.values()].filter(
		(verdict) => verdict.label === "attributable" && !verdict.spanVerified,
	).length;
	return { verdicts, stats };
}
