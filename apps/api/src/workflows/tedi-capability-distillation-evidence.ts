import { asRecord } from "@tedix/api-contract/utils/is-record";

/** Evidence window: graded outcomes older than this don't inform the profile. */
export const CAPABILITY_DISTILL_LOOKBACK_DAYS = 30;

/** Minimum graded outcomes before a tedi gets a distilled profile (noise floor). */
export const CAPABILITY_DISTILL_MIN_EVIDENCE = 3;

/** Max evidence rows fed to the model per tedi (newest-first sample). */
const CAPABILITY_DISTILL_EVIDENCE_ROW_CAP = 20;

/** Objective excerpt length in the prompt — keeps per-row token cost tiny. */
const CAPABILITY_DISTILL_OBJECTIVE_CHARS = 120;

/**
 * Refresh gate: a profile updated within this window is skipped, so the
 * 8-hourly reflection cron distills each tedi at most once per night
 * (idempotent per night) and a retried step re-runs cheaply.
 */
const CAPABILITY_DISTILL_REFRESH_HOURS = 20;

/** Stored description length cap — the router prompt renders this verbatim. */
const CAPABILITY_DESCRIPTION_MAX_CHARS = 600;

export const CAPABILITY_DISTILL_SYSTEM_PROMPT =
	"You summarize a tedi's delegation track record. From the graded PASS/FAIL outcomes and their objectives, write a 2-3 sentence capability description grounded ONLY in this evidence: what kinds of objectives this worker reliably succeeds at, and where it fails or is unproven. Plain text only — no preamble, no bullets, no markdown.";

interface CapabilityEvidenceEvalRow {
	/** harness_subject_eval_results.tedi_id (fallback identity). */
	tediId: string | null;
	passed: boolean;
	/** Eval-row metadata — carries `delegatedTediId` + `runId` stamps. */
	metadata: Record<string, unknown> | null;
}

interface TediCapabilityEvidence {
	tediId: string;
	/** Passed outcomes over the whole window (not just the sampled rows). */
	passed: number;
	/** Total graded outcomes over the whole window. */
	total: number;
	/** Newest-first sample, capped at CAPABILITY_DISTILL_EVIDENCE_ROW_CAP. */
	samples: Array<{ runId: string | null; passed: boolean }>;
}

/**
 * Group newest-first tedi-selection eval rows per tedi: full pass/total counts
 * plus a capped newest-first sample of (runId, passed) pairs for the prompt.
 * Rows with no resolvable tedi (neither `metadata.delegatedTediId` nor the
 * row's own `tediId`) are dropped — mirrors `summarizeTediSelectionPriors`.
 */
export function groupCapabilityEvidence(
	rowsNewestFirst: CapabilityEvidenceEvalRow[],
): Map<string, TediCapabilityEvidence> {
	const out = new Map<string, TediCapabilityEvidence>();
	for (const row of rowsNewestFirst) {
		const fromMeta =
			typeof row.metadata?.delegatedTediId === "string"
				? (row.metadata.delegatedTediId as string)
				: null;
		const tediId = fromMeta ?? row.tediId;
		if (!tediId) continue;
		let entry = out.get(tediId);
		if (!entry) {
			entry = { tediId, passed: 0, total: 0, samples: [] };
			out.set(tediId, entry);
		}
		entry.total += 1;
		if (row.passed) entry.passed += 1;
		if (entry.samples.length < CAPABILITY_DISTILL_EVIDENCE_ROW_CAP) {
			const runId =
				typeof row.metadata?.runId === "string"
					? (row.metadata.runId as string)
					: null;
			entry.samples.push({ runId, passed: row.passed });
		}
	}
	return out;
}

/**
 * Pure distill/skip decision: enough evidence AND no fresh profile. `null`
 * or unparsable `existingUpdatedAt` counts as "never distilled" → distill.
 */
export function shouldDistillTediCapability(input: {
	total: number;
	existingUpdatedAt: string | null;
	nowMs: number;
}): boolean {
	if (input.total < CAPABILITY_DISTILL_MIN_EVIDENCE) return false;
	if (!input.existingUpdatedAt) return true;
	const updatedMs = Date.parse(input.existingUpdatedAt);
	if (!Number.isFinite(updatedMs)) return true;
	return (
		input.nowMs - updatedMs >= CAPABILITY_DISTILL_REFRESH_HOURS * 60 * 60 * 1000
	);
}

/**
 * Extract the delegation objective from a kernel run's metadata — the work
 * order stamp `homeDelegation.workOrder.objective` (same nesting
 * `resolveDelegatedTediId` reads for the target tedi).
 */
export function extractDelegationObjective(
	metadata: Record<string, unknown> | null | undefined,
): string | null {
	const workOrder = asRecord(asRecord(metadata?.homeDelegation)?.workOrder);
	const objective = workOrder?.objective;
	return typeof objective === "string" && objective.trim()
		? objective.trim()
		: null;
}

/** Collapse whitespace + cap an objective excerpt for the prompt. */
function truncateObjective(objective: string): string {
	const collapsed = objective.replace(/\s+/g, " ").trim();
	return collapsed.length > CAPABILITY_DISTILL_OBJECTIVE_CHARS
		? `${collapsed.slice(0, CAPABILITY_DISTILL_OBJECTIVE_CHARS - 1).trimEnd()}…`
		: collapsed;
}

/**
 * Render the graded-outcome lines for the prompt. Entries whose objective
 * could not be resolved are skipped — a bare PASS/FAIL with no objective
 * teaches the model nothing about WHAT kind of work it was.
 */
export function buildCapabilityEvidenceLines(
	entries: Array<{ objective: string | null; passed: boolean }>,
): string[] {
	const lines: string[] = [];
	for (const entry of entries) {
		if (!entry.objective?.trim()) continue;
		lines.push(
			`- ${entry.passed ? "PASS" : "FAIL"}: ${truncateObjective(entry.objective)}`,
		);
	}
	return lines;
}

/** Pure prompt builder — tiny, bounded by the line/objective caps above. */
export function buildCapabilityDistillationPrompt(input: {
	tediName: string;
	passed: number;
	total: number;
	lines: string[];
}): string {
	return [
		`Worker: ${input.tediName}`,
		`Track record: ${input.passed}/${input.total} delegated objectives passed in the last ${CAPABILITY_DISTILL_LOOKBACK_DAYS} days.`,
		"Graded delegations (newest first):",
		...input.lines,
	].join("\n");
}

/**
 * Pure model-output sanitizer: strip code fences / symmetric quote wrappers,
 * collapse to single-line prose, cap at CAPABILITY_DESCRIPTION_MAX_CHARS.
 * Returns `null` for empty output so the caller stores nothing rather than
 * junk (the router prompt renders this verbatim).
 */
export function sanitizeLearnedDescription(
	raw: string | null | undefined,
): string | null {
	if (typeof raw !== "string") return null;
	let text = raw.trim();
	// Strip a markdown code fence wrapper (```...```), if any.
	text = text.replace(/^```[a-z]*\s*/i, "").replace(/```\s*$/, "");
	text = text.replace(/\s+/g, " ").trim();
	// Unwrap a symmetric quote wrapper.
	const wrapped = text.match(/^["'“”](.*)["'“”]$/);
	const inner = wrapped?.[1]?.trim();
	if (inner) text = inner;
	if (!text) return null;
	if (text.length > CAPABILITY_DESCRIPTION_MAX_CHARS) {
		text = `${text.slice(0, CAPABILITY_DESCRIPTION_MAX_CHARS - 1).trimEnd()}…`;
	}
	return text;
}
