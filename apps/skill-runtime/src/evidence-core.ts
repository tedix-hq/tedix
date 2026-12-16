/**
 * Grounding primitives — pure logic behind the host-side `env.EVIDENCE` bridge.
 *
 * This module holds every decision a tenant workflow must not be able to make
 * for itself: what counts as an exact quote, which passage a claim is checked
 * against, how a judge verdict maps to a three-way label, and how a grounding
 * score is computed. `evidence.ts` wires these to the network (scrape + judge)
 * and to durable artifacts; nothing here touches I/O, so it is unit-testable in
 * plain Bun and cannot be shadowed by tenant code.
 *
 * The verification ladder:
 *
 *  1. EXACT — the quote appears verbatim (normalized) in the scraped page.
 *     A pass is proof: `attributable` / `exact_quote_found`.
 *  2. ENTAILMENT — exact substring is a SUFFICIENT condition for support, never
 *     a NECESSARY one (models paraphrase; most real quotes fail stage 1 for that
 *     reason alone). Ask an LLM judge whether the CITED passage supports the
 *     claim — and only the cited passage. Pooling every source into one blob
 *     lets a claim that is "supported somewhere" be attributed to the wrong page.
 *
 * The label is three-way, not binary. `extrapolatory` — the passage is related
 * but does not state the claim (a page reports a price rise, separately mentions
 * a heatwave, and never links them) — is the real-world failure mode and the
 * default whenever the judge is unsure. Only `attributable` sets `verified`.
 *
 * And the judge itself is not trusted. It is the same tedi that wrote the claim
 * (deliberately — it has the domain expertise), so its verdict is only
 * defensible if it is CHECKABLE. An `attributable` verdict must therefore carry
 * a `span`: the verbatim sentence(s) from the passage that state the claim. The
 * span is checked with the same exact-match machinery a citation is checked
 * with; a span that does not occur in the passage the judge was shown is a
 * hallucination, and the verdict is downgraded to `unsupported`. That is the
 * whole trick: the judge does not get to assert, it has to point.
 */

import type { CapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";

export const EVIDENCE_SCHEMA_VERSION = 1;

/**
 * Minimum normalized quote length for a stage-1 exact match. Shorter needles
 * hit by accident, and an accidental hit is a fabricated citation.
 */
export const MIN_EXACT_QUOTE_CHARS = 28;

/**
 * Judge batch size. Small batches keep replies parseable and limit the number
 * of items affected by an unavailable or malformed response.
 */
export const ENTAILMENT_BATCH_SIZE = 4;

/** Characters of scraped markdown handed to the judge for a single item. */
export const PASSAGE_WINDOW_CHARS = 1200;

/**
 * Longest verbatim span we keep from a judge. Long enough for the sentence or
 * two that actually state a claim, short enough that a judge cannot smuggle a
 * whole passage back as its "evidence" and blow the sealed exchange past the
 * inline artifact cap.
 */
export const JUDGE_SPAN_MAX_CHARS = 600;

/** Bounds on the sealed judge exchange. Audit evidence, not a transcript dump. */
export const JUDGE_PROMPT_SEAL_CHARS = 9_000;
export const JUDGE_REPLY_SEAL_CHARS = 3_000;
export const JUDGE_ERROR_SEAL_CHARS = 500;

/** MCP surface the platform uses to fetch the page a citation points at. */
export const EVIDENCE_SCRAPE_NAMESPACE = "firecrawl";
export const EVIDENCE_SCRAPE_METHOD = "firecrawl_scrape";

/**
 * MCP surface the platform uses to READ a cited passage and judge it.
 *
 * The judge uses the platform model path, requiring no separate vendor
 * credential and sharing the capability gate, receipts, and idempotency
 * identity used by other tool calls.
 */
export const EVIDENCE_JUDGE_NAMESPACE = "tedi";
export const EVIDENCE_JUDGE_METHOD = "run_tedi_turn";

/**
 * Capability manifest the PLATFORM uses to fetch a cited page and judge it.
 * Deliberately not the skill's manifest: grounding is a platform guarantee, so
 * a skill inherits verification without declaring scrape access — and a skill
 * with no network capability still cannot read a page through it, because
 * `verify()` returns labels and digests, never page content.
 */
export const PLATFORM_EVIDENCE_MANIFEST: CapabilityManifest = {
	mcp: {
		[EVIDENCE_SCRAPE_NAMESPACE]: [EVIDENCE_SCRAPE_METHOD],
		[EVIDENCE_JUDGE_NAMESPACE]: [EVIDENCE_JUDGE_METHOD],
	},
	network: false,
	rationale: { mode: "off" },
	expectedAnnotations: { destructive: false, readOnly: false },
	grounding: { required: false, minCausalScore: 1, enforce: "warn" },
	schedule: null,
	reliability: null,
	// The judge is a platform call, not a tenant reasoner: no env.REASON grant.
	reason: { enabled: false, maxCalls: null },
};

export type EvidenceStatus =
	/** The cited page states the claim. The only status that grounds a claim. */
	| "attributable"
	/** Related, but the page does not state the claim. Default when unsure. */
	| "extrapolatory"
	/** The page states the opposite. */
	| "contradictory"
	/** Could not be established (scrape failed, judge unavailable, no verdict). */
	| "unsupported";

export type EvidenceReason =
	| "exact_quote_found"
	| "entailment_supported"
	| "entailment_extrapolatory"
	| "entailment_contradictory"
	| "entailment_unavailable"
	| "entailment_unparseable"
	/** Judge said `attributable` but produced no span to back it. */
	| "judge_span_missing"
	/**
	 * Judge said `attributable` and produced a span that does not occur in the
	 * passage it was shown (or is too short to mean anything). The judge
	 * hallucinated its own evidence — the verdict is discarded.
	 */
	| "judge_span_unverified"
	| "judge_unavailable"
	| "quote_missing"
	| "scrape_failed"
	| "scrape_empty";

export type ClaimKind = "observation" | "causal" | "recommendation";

/** Which rung of the ladder produced this item's verdict. */
export type EvidenceStage = "exact" | "entailment" | "none";

/**
 * How a judge verdict was obtained — the reliability ladder's receipt.
 *
 * `retry`/`item_fallback` recover a missing verdict. `span_repair` is different:
 * the verdict was there, but it asserted `attributable` without the verbatim span
 * that backs it, and one re-ask produced the span. Keep them distinct — folding
 * span repair into `retry` makes a format failure indistinguishable from a
 * dropped verdict in the sealed record, and they need different fixes.
 */
export type JudgeRecovery = "batch" | "retry" | "item_fallback" | "span_repair";

export interface EvidenceItem {
	id: string;
	subjectId: string | null;
	url: string;
	title: string | null;
	publishedDate: string | null;
	quote: string;
	claim: string;
	/** SHA-256 of the exact scraped bytes the verdict was taken against. */
	sha256: string | null;
	fetchedAt: string | null;
	status: EvidenceStatus;
	reason: EvidenceReason;
	/** True only for `attributable`. Never authored by tenant code. */
	verified: boolean;
	/** Content digest of (url, quote, subject) — the item's stable identity. */
	digest: string;
	/** `entailment` means the judge was consulted, whether or not it answered. */
	stage: EvidenceStage;
	/**
	 * What the judge said and what decided it. Every field is optional because
	 * records sealed before a given field existed are still valid evidence — but
	 * None of them is load-bearing for trust: `status`/`verified` above are
	 * computed host-side from the span check, not from anything here.
	 */
	judge?: {
		label: string;
		reason?: string;
		/** Judge identity — who decided this. */
		model: string;
		recovery: JudgeRecovery;
		/**
		 * The verbatim sentence(s) from the cited passage that state the claim.
		 * Present only when it was checked against that passage and found — so it
		 * can be shown to a user as "here is the sentence that backs this claim".
		 */
		span?: string;
		/** False on an `attributable` label whose span did not survive the check. */
		spanVerified?: boolean;
		/** Which prompt contract produced this verdict. */
		promptVersion?: string;
		/** SHA-256 of the exact prompt text the judge was sent. */
		promptHash?: string;
		/** Sealed judge exchange (prompt + raw reply) this verdict came from. */
		exchangePath?: string;
	} | null;
}

export interface ClaimInput {
	id: string;
	kind: ClaimKind;
	evidenceIds: string[];
	text?: string;
}

export interface UnsupportedClaim {
	claimId: string;
	kind: ClaimKind;
	/** Statuses actually observed for the claim's cited evidence, host-side. */
	statuses: EvidenceStatus[];
	reason: "no_evidence_cited" | "no_attributable_evidence";
}

export interface JudgeStats {
	/** Items that reached the judge (stage-1 misses with a scraped page). */
	requested: number;
	/** Items the judge returned a usable verdict for, after all recovery. */
	resolved: number;
	/** Verdicts recovered by the one retry of a missing/unparseable batch. */
	recoveredByRetry: number;
	/** Verdicts recovered by the final one-item-per-call fallback. */
	recoveredByItemFallback: number;
	/** Items that never got a verdict → `unsupported`, never `attributable`. */
	unavailable: number;
	/**
	 * `attributable` verdicts thrown out because the judge could not point at a
	 * real sentence in the passage it was shown. This is the judge's hallucination
	 * rate, measured rather than assumed — a number that climbs is a judge (or a
	 * prompt) that has stopped being trustworthy.
	 */
	spanRejected: number;
	/**
	 * Attributable verdicts whose missing span was recovered by one re-ask.
	 * A high number here means the judge is bad at the reply format, not that it
	 * is lying — track it separately from `spanRejected`, which counts spans that
	 * were produced and did not match the passage (i.e. fabrications we caught).
	 */
	spanRepaired: number;
}

export interface GroundingSummary {
	schemaVersion: number;
	evidenceItems: number;
	attributableItems: number;
	exactMatches: number;
	entailedMatches: number;
	causalClaims: number;
	groundedCausalClaims: number;
	/** grounded causal claims / causal claims. 1 when there are none. */
	causalGroundingScore: number;
	/** grounded claims / all claims. 1 when there are none. */
	groundingScore: number;
	unsupported: UnsupportedClaim[];
	/** Entailment-judge reliability, derived from the sealed evidence records. */
	judge: JudgeStats;
}

export interface GroundingPolicySnapshot {
	required: boolean;
	minCausalScore: number;
	/** Present on policies pinned after the enforcement ratchet shipped. */
	enforce?: "warn" | "fail";
}

export type GroundingPolicyVerdictCode =
	| "grounding_satisfied"
	| "grounding_score_not_called"
	| "grounding_below_min_causal_score";

export interface GroundingPolicyVerdict {
	schemaVersion: number;
	verdict: "ok" | "warn";
	code: GroundingPolicyVerdictCode;
	message: string;
	policy: GroundingPolicySnapshot;
	causalGroundingScore: number | null;
	groundingScore: number | null;
}

/**
 * Fold the cosmetic differences between a model's quote and a scraper's
 * markdown: unicode form, curly quotes, dashes, non-breaking space, case, and
 * whitespace runs. Everything that survives is signal.
 */
export function normalizeEvidenceText(value: string): string {
	return value
		.normalize("NFKC")
		.replace(/[‘’‚‛′]/g, "'")
		.replace(/[“”„‟″]/g, '"')
		.replace(/[‐-―−]/g, "-")
		.replace(/…/g, "...")
		.replace(/[   ]/g, " ")
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Stage 1. A normalized substring hit on a quote of real length is proof the
 * page said it. Shorter than {@link MIN_EXACT_QUOTE_CHARS} we refuse to call it
 * proof — the false-positive rate on a short needle is the whole problem.
 */
export function exactQuoteMatch(page: string, quote: string): boolean {
	const needle = normalizeEvidenceText(quote);
	if (needle.length < MIN_EXACT_QUOTE_CHARS) return false;
	return normalizeEvidenceText(page).includes(needle);
}

// --- Research cache -------------------------------------------------------
// Pure logic behind env.EVIDENCE.cacheGet/cachePut (the R2 I/O lives in the
// bridge). The cache memoizes the DISCOVERY phase (public web research), never a
// verdict — verify()/score() still run host-side on whatever it returns.

export interface ResearchCacheEntry {
	schemaVersion: number;
	storedAt: number;
	skillId?: string;
	key?: string;
	value: unknown;
}

export interface ResearchCacheRead {
	hit: boolean;
	value: unknown;
	ageMs: number | null;
}

/**
 * R2 key for a research-cache entry. Scoped by the host-trusted `skillId` so a
 * tenant can only address its own skill's cache — it supplies just the key
 * suffix (e.g. `2026-W29:4021234`), never the skill prefix. Both segments are
 * sanitized to a safe R2 key charset.
 */
export function researchCachePath(skillId: string, key: string): string {
	const skill = (skillId || "unknown").replace(/[^A-Za-z0-9_-]/g, "_");
	const safeKey = key.replace(/[^A-Za-z0-9:._-]/g, "_").slice(0, 300);
	return `research-cache/${skill}/${safeKey}.json`;
}

/**
 * Interpret a stored cache body under a freshness bound. A miss (null body,
 * unparseable, or older than `maxAgeMs`) means the discovery phase simply runs.
 * `nowMs` is supplied by the caller so this stays pure and Bun-testable.
 */
export function readResearchCache(
	body: string | null | undefined,
	opts: { maxAgeMs?: number; nowMs: number },
): ResearchCacheRead {
	const miss: ResearchCacheRead = { hit: false, value: null, ageMs: null };
	if (!body) return miss;
	let entry: ResearchCacheEntry | null = null;
	try {
		entry = JSON.parse(body) as ResearchCacheEntry;
	} catch {
		return miss;
	}
	const storedAt = Number(entry?.storedAt ?? 0);
	const ageMs =
		Number.isFinite(storedAt) && storedAt > 0 ? opts.nowMs - storedAt : null;
	if (opts.maxAgeMs != null && ageMs != null && ageMs > opts.maxAgeMs) {
		return { hit: false, value: null, ageMs };
	}
	return { hit: true, value: entry?.value ?? null, ageMs };
}

/** Serialize a cache entry body. `nowMs` supplied by the caller (purity). */
export function writeResearchCache(input: {
	skillId: string;
	key: string;
	value: unknown;
	nowMs: number;
}): string {
	return JSON.stringify({
		schemaVersion: 1,
		storedAt: input.nowMs,
		skillId: input.skillId,
		key: input.key,
		value: input.value,
	});
}

/** Content-addressed identity of an evidence item: (url, quote, subject). */
export function evidenceItemDigestInput(input: {
	url: string;
	quote: string;
	subjectId: string | null;
}): string {
	return [
		input.url,
		normalizeEvidenceText(input.quote),
		input.subjectId ?? "",
		// NUL separator, written as an ESCAPE: a raw 0x00 byte here makes grep and
		// ripgrep classify this whole file as binary and silently skip it.
	].join("\u0000");
}

/**
 * Run-scoped evidence id. Derived from the item's INDEX so it is identical on
 * every retry of the step that produced it (a counter would drift as soon as a
 * step re-ran). `digestSuffix` is only supplied on the collision path: a second
 * `verify()` call in the same run whose item N is a *different* item than the
 * already-sealed item N. Without the suffix that item would silently inherit
 * the earlier item's verdict — the same cross-source conflation this primitive
 * exists to prevent.
 */
export function evidenceItemId(index: number, digestSuffix?: string): string {
	const base = `e${index + 1}`;
	return digestSuffix ? `${base}_${digestSuffix.slice(0, 8)}` : base;
}

/** Durable artifact path for one evidence snapshot. */
export function evidenceArtifactPath(id: string): string {
	return `evidence/${id}.json`;
}

/**
 * Durable artifact path for one judge exchange (one call: its prompt, its raw
 * reply, its parsed verdicts).
 *
 * Keyed by the call's sequence within the verification pass AND the hash of the
 * prompt actually sent. The hash makes the path content-addressed (a replayed
 * call seals once); the sequence keeps a retry of the *same* prompt — the one
 * case where two calls are byte-identical, e.g. a batch that threw and was
 * retried whole — from being swallowed by first-writer-wins, so a failed
 * exchange and its recovery are both on the record.
 */
export function judgeExchangeArtifactPath(
	sequence: number,
	promptHash: string,
): string {
	const seq = String(sequence).padStart(2, "0");
	return `evidence/judge/${seq}-${promptHash.slice(0, 12)}.json`;
}

export const GROUNDING_SUMMARY_PATH = "evidence/grounding.json";
export const GROUNDING_POLICY_PATH = "evidence/policy.json";

function passageTerms(quote: string): string[] {
	return [
		...new Set(
			normalizeEvidenceText(quote)
				.split(/[^a-z0-9äöüåæøéèíóúñ%.,-]+/i)
				.map((term) => term.replace(/^[.,-]+|[.,-]+$/g, ""))
				.filter((term) => term.length >= 4),
		),
	];
}

/**
 * Select the passage a claim is checked against: the window of scraped markdown
 * with the best term overlap with the quote.
 *
 * This is the anti-conflation control. The judge only ever sees the passage the
 * item itself cites — never a pooled blob of every source — so a claim that is
 * "supported somewhere in the corpus" cannot be attributed to a page that never
 * said it.
 */
export function selectCitedPassage(
	markdown: string,
	quote: string,
	windowChars: number = PASSAGE_WINDOW_CHARS,
): string {
	if (markdown.length <= windowChars) return markdown;
	const terms = passageTerms(quote);
	if (terms.length === 0) return markdown.slice(0, windowChars);

	const haystack = normalizeEvidenceText(markdown);
	// Normalization can change length; score on a proportional projection of the
	// raw text so the returned window is always real source bytes.
	const stride = Math.max(Math.floor(windowChars / 4), 1);
	let bestStart = 0;
	let bestScore = -1;
	for (let start = 0; start < markdown.length; start += stride) {
		const rawWindow = markdown.slice(start, start + windowChars);
		const window = normalizeEvidenceText(rawWindow);
		let score = 0;
		for (const term of terms) if (window.includes(term)) score++;
		if (score > bestScore) {
			bestScore = score;
			bestStart = start;
			if (score === terms.length) break;
		}
	}
	// No term hit anywhere: hand over the head of the document rather than an
	// arbitrary window, so the judge sees the page's actual subject.
	if (bestScore <= 0 && !haystack.includes(normalizeEvidenceText(quote))) {
		return markdown.slice(0, windowChars);
	}
	return markdown.slice(bestStart, bestStart + windowChars);
}

/**
 * Reconstruct judge reliability from the sealed evidence records. Derived, not
 * reported: the numbers come from the same host-written records the score does,
 * so a run's claimed recovery rate is always the one that actually happened.
 */
export function deriveJudgeStats(evidence: EvidenceItem[]): JudgeStats {
	const consulted = evidence.filter((item) => item.stage === "entailment");
	const answered = consulted.filter((item) => Boolean(item.judge));
	return {
		requested: consulted.length,
		resolved: answered.length,
		recoveredByRetry: answered.filter(
			(item) => item.judge?.recovery === "retry",
		).length,
		recoveredByItemFallback: answered.filter(
			(item) => item.judge?.recovery === "item_fallback",
		).length,
		unavailable: consulted.length - answered.length,
		// Sealed proof of how often the judge claimed support it could not point at.
		// Explicit `false` only: a record sealed before spans existed is unknown,
		// not rejected.
		spanRejected: answered.filter(
			(item) =>
				item.judge?.label === "attributable" &&
				item.judge?.spanVerified === false,
		).length,
		// A span the judge only produced when asked twice. Format non-compliance,
		// not dishonesty — but if this climbs, the prompt is the thing to fix.
		spanRepaired: answered.filter(
			(item) => item.judge?.recovery === "span_repair",
		).length,
	};
}

/**
 * Compute the grounding summary. Callers pass evidence that was labeled
 * host-side; this never reads a tenant-authored status.
 */
export function scoreGrounding(input: {
	claims: ClaimInput[];
	evidence: EvidenceItem[];
}): GroundingSummary {
	const byId = new Map(input.evidence.map((item) => [item.id, item]));
	const attributable = input.evidence.filter(
		(item) => item.status === "attributable",
	);

	const unsupported: UnsupportedClaim[] = [];
	let groundedClaims = 0;
	let causalClaims = 0;
	let groundedCausalClaims = 0;

	for (const claim of input.claims) {
		const cited = claim.evidenceIds
			.map((id) => byId.get(id))
			.filter((item): item is EvidenceItem => Boolean(item));
		const grounded = cited.some((item) => item.status === "attributable");
		if (claim.kind === "causal") causalClaims++;
		if (grounded) {
			groundedClaims++;
			if (claim.kind === "causal") groundedCausalClaims++;
		} else {
			unsupported.push({
				claimId: claim.id,
				kind: claim.kind,
				statuses: cited.map((item) => item.status),
				reason:
					claim.evidenceIds.length === 0
						? "no_evidence_cited"
						: "no_attributable_evidence",
			});
		}
	}

	return {
		schemaVersion: EVIDENCE_SCHEMA_VERSION,
		evidenceItems: input.evidence.length,
		attributableItems: attributable.length,
		exactMatches: attributable.filter(
			(item) => item.reason === "exact_quote_found",
		).length,
		entailedMatches: attributable.filter(
			(item) => item.reason === "entailment_supported",
		).length,
		causalClaims,
		groundedCausalClaims,
		// A skill that makes no causal claim is trivially grounded on causality.
		causalGroundingScore:
			causalClaims === 0 ? 1 : groundedCausalClaims / causalClaims,
		groundingScore:
			input.claims.length === 0 ? 1 : groundedClaims / input.claims.length,
		unsupported,
		judge: deriveJudgeStats(input.evidence),
	};
}

/**
 * Pull markdown out of whatever the scrape tool returned. Firecrawl's shape has
 * drifted across gateway/code-mode paths (bare string, `{ markdown }`,
 * `{ data: { markdown } }`), and an unrecognized shape must read as "no page" —
 * an empty page can only ever produce `unsupported`, never a grounded claim.
 */
export function extractScrapedMarkdown(value: unknown): string {
	if (typeof value === "string") return value;
	if (!value || typeof value !== "object") return "";
	const record = value as Record<string, unknown>;
	for (const key of ["markdown", "content", "text", "html", "rawHtml"]) {
		const candidate = record[key];
		if (typeof candidate === "string" && candidate.length > 0) return candidate;
	}
	for (const key of ["data", "result", "document", "page"]) {
		const nested = record[key];
		if (nested && typeof nested === "object") {
			const found = extractScrapedMarkdown(nested);
			if (found) return found;
		}
	}
	return "";
}

/**
 * Grounding policy verdict for a run.
 *
 * WARN, never fail. `grounding.required: true` means the workflow was supposed
 * to call `EVIDENCE.score()`; hard-failing the run on a missed call would break
 * every skill written before this primitive existed, and a run that produced
 * real work should not be destroyed to punish a missing receipt. The verdict is
 * durable evidence — the dashboard and API read it generically — so an
 * ungrounded run is visible without being unrecoverable.
 */
export function evaluateGroundingPolicy(
	policy: GroundingPolicySnapshot,
	summary: GroundingSummary | null,
): GroundingPolicyVerdict {
	const base = {
		schemaVersion: EVIDENCE_SCHEMA_VERSION,
		policy,
		causalGroundingScore: summary?.causalGroundingScore ?? null,
		groundingScore: summary?.groundingScore ?? null,
	};
	if (!summary) {
		return {
			...base,
			verdict: "warn",
			code: "grounding_score_not_called",
			message:
				"the skill manifest declares capabilities.grounding.required: true but the workflow never called env.EVIDENCE.score(), so this run published claims with no grounding receipt",
		};
	}
	if (summary.causalGroundingScore < policy.minCausalScore) {
		const ungrounded = summary.unsupported
			.filter((claim) => claim.kind === "causal")
			.map((claim) => claim.claimId);
		return {
			...base,
			verdict: "warn",
			code: "grounding_below_min_causal_score",
			message: `causal grounding ${summary.causalGroundingScore.toFixed(2)} is below the manifest minimum ${policy.minCausalScore.toFixed(2)}${
				ungrounded.length
					? ` — ungrounded causal claims: ${ungrounded.join(", ")}`
					: ""
			}`,
		};
	}
	return {
		...base,
		verdict: "ok",
		code: "grounding_satisfied",
		message: `causal grounding ${summary.causalGroundingScore.toFixed(2)} satisfies the manifest minimum ${policy.minCausalScore.toFixed(2)}`,
	};
}
