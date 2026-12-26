/**
 * Bounded per-turn long-term memory recall for the brain-digest addendum.
 *
 * The API uses bounded hybrid recall. This outer budget includes transport;
 * a delayed request must not hold the first model call. Trivial acknowledgements
 * carry no query worth searching and skip recall entirely.
 */

import type { MemorySearchResult } from "./brain/platform-client-memory";
import { logTediSourceFailure } from "./context-failure-log";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";

/**
 * The memory search stops itself at 750 ms (`HYBRID_RECALL_BUDGET_MS` in the
 * API), so a budget at or under that left no room for the request round trip.
 * On 16 Dec 7 of 22 turns timed out at 800 ms; the budget adds that headroom.
 */
export const MEMORY_RECALL_BUDGET_MS = 1_200;
const MEMORY_RECALL_LIMIT = 6;
/**
 * A Home delegation has no one waiting on its first token, and its answer
 * often IS the tedi's memory. At 800 ms a CFO memory check lost every fact to
 * an 834 ms search (23 Oct) and spent its tool budget hunting for them.
 */
export const DELEGATED_MEMORY_RECALL_BUDGET_MS = 5_000;
export const DELEGATED_MEMORY_RECALL_LIMIT = 12;

export type MemoryRecallOutcome =
	| "skipped_trivial"
	| "unavailable"
	| "timed_out"
	| "failed"
	| "completed"
	/** A person's chat follow-up reused the previous turn's recall. */
	| "reused";

export interface MemoryRecallReport {
	outcome: MemoryRecallOutcome;
	durationMs: number;
	factCount: number;
	/** Ids of the facts placed in the prompt block. */
	factIds: string[];
}

/**
 * Whole-message acknowledgements and continuations. Exact matches only, after
 * normalization: anything longer or different still recalls.
 */
const TRIVIAL_RECALL_MESSAGES = new Set([
	"ok",
	"okay",
	"k",
	"kk",
	"yes",
	"y",
	"yep",
	"yeah",
	"yup",
	"sure",
	"no",
	"nope",
	"thanks",
	"thank you",
	"thx",
	"ty",
	"continue",
	"go",
	"go ahead",
	"go on",
	"proceed",
	"next",
	"do it",
	"make it happen",
	"sounds good",
	"got it",
	"great",
	"cool",
	"lgtm",
]);

/**
 * True when `userText` is too trivial to search memory with: empty or
 * punctuation-only, digits only (a menu choice), or an exact acknowledgement /
 * continuation such as "ok", "continue" or "go ahead" (case, surrounding
 * punctuation and a leading/trailing "please" ignored). Conservative: when in
 * doubt, recall.
 */
export function isTrivialRecallQuery(userText: string): boolean {
	const normalized = userText
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!normalized) return true;
	if (/^[\d ]+$/.test(normalized)) return true;
	const core = normalized.replace(/^please /, "").replace(/ please$/, "");
	return TRIVIAL_RECALL_MESSAGES.has(core);
}

function formatRecallBlock(
	result: MemorySearchResult,
	maxChars = Infinity,
): {
	block: string;
	factCount: number;
	factIds: string[];
} {
	const factIds: string[] = [];
	let remaining = maxChars - 250; // Heading, separator and external fence.
	const facts = result.results.flatMap(({ factId, fact, provenance }) => {
		const text = fact?.content || fact?.summary;
		if (!text) return [];
		const why = provenance?.arms.length
			? ` [recalled: ${provenance.arms.map((arm) => arm.arm).join(", ")}]`
			: "";
		const replaced = provenance?.replacesFactIds?.length
			? ` [replaces: ${provenance.replacesFactIds.join(", ")}]`
			: "";
		const prefix = fact?.metadata?.verifyBeforeUse
			? "[Historical; verify current state before use] "
			: "";
		const suffix = why + replaced;
		const maxTextChars = remaining - prefix.length - suffix.length - 3;
		const excerpt = text.length <= maxTextChars ? text : fact?.summary;
		if (!excerpt || excerpt.length > maxTextChars) return [];
		const line = prefix + excerpt + suffix;

		remaining -= line.length + 3;
		factIds.push(fact?.id ?? factId);
		return [line];
	});
	if (facts.length === 0) return { block: "", factCount: 0, factIds: [] };
	return {
		block: [
			"# Relevant Long-Term Memory",
			"Relevant facts retrieved by the platform and validated against canonical D1 memory.",
			wrapUntrustedInput(facts.map((fact) => `- ${fact}`).join("\n"), "memory"),
		].join("\n\n"),
		factCount: facts.length,
		factIds,
	};
}

/**
 * Recall the "Relevant Long-Term Memory" block for one turn, waiting at most
 * `budgetMs`. `search` returns `null` when no platform client is available and
 * receives the budget as its transport cap, so a slow search is abandoned
 * rather than left holding a connection. Never rejects: a skip, timeout or
 * failure yields an empty block and the turn continues, so failures log at
 * warn.
 */
export async function recallLongTermMemoryBlock(input: {
	userText: string;
	search: (
		query: string,
		limit: number,
		timeoutMs: number,
	) => Promise<MemorySearchResult | null>;
	budgetMs?: number;
	limit?: number;
	maxChars?: number;
}): Promise<MemoryRecallReport & { block: string }> {
	const started = performance.now();
	const budgetMs = input.budgetMs ?? MEMORY_RECALL_BUDGET_MS;
	const done = (
		outcome: MemoryRecallOutcome,
		block = "",
		factCount = 0,
		factIds: string[] = [],
	): MemoryRecallReport & { block: string } => ({
		outcome,
		block,
		factCount,
		factIds,
		durationMs: Math.round(performance.now() - started),
	});
	if (isTrivialRecallQuery(input.userText)) return done("skipped_trivial");

	type Settled =
		| { kind: "result"; result: MemorySearchResult | null }
		| { kind: "failed" }
		| { kind: "timed_out" };
	let budgetElapsed = false;
	const search: Promise<Settled> = Promise.resolve()
		.then(() =>
			input.search(
				input.userText,
				input.limit ?? MEMORY_RECALL_LIMIT,
				budgetMs,
			),
		)
		.then(
			(result): Settled => ({ kind: "result", result }),
			(error): Settled => {
				// The transport cap is the budget: a rejection after the turn
				// stopped waiting is that timeout, already reported as `timed_out`.
				if (!budgetElapsed)
					logTediSourceFailure("memory_recall", "query", error);
				return { kind: "failed" };
			},
		);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<Settled>((resolve) => {
		timer = setTimeout(() => {
			budgetElapsed = true;
			resolve({ kind: "timed_out" });
		}, budgetMs);
	});
	try {
		const settled = await Promise.race([search, timeout]);
		if (settled.kind === "timed_out") return done("timed_out");
		if (settled.kind === "failed") return done("failed");
		if (!settled.result) return done("unavailable");
		const { block, factCount, factIds } = formatRecallBlock(
			settled.result,
			input.maxChars,
		);
		return done("completed", block, factCount, factIds);
	} catch (error) {
		logTediSourceFailure("memory_recall", "query", error);
		return done("failed");
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
