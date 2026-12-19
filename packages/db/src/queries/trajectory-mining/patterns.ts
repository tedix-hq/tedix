import type { RunToolSequence } from "./refs";

/** Default number of distinct successful runs required to qualify a routine. */
export const DEFAULT_MIN_SUPPORT = 3;

/** Minimum tool-call sequence length worth crystallizing. */
const DEFAULT_MIN_SEQUENCE_LENGTH = 2;

/** Contiguous window ceiling — longer routines belong in skill workflows. */
const DEFAULT_MAX_SEQUENCE_LENGTH = 8;

/**
 * A sequence must involve at least this many DISTINCT tools. Blocks the
 * degenerate `code, code` / `bash, bash` repetition patterns that carry no
 * routine structure.
 */
const DEFAULT_MIN_DISTINCT_TOOLS = 2;

/** Delimiter for the human-readable pattern key. */
const KEY_DELIMITER = " > ";

export interface MineOptions {
	minSupport?: number;
	minLength?: number;
	maxLength?: number;
	minDistinctTools?: number;
}

/** A recurring tool-call sequence with its supporting run evidence. */
export interface MinedToolSequencePattern {
	/** Ordered tool names of the routine. */
	tools: string[];
	/** Human-readable deterministic key: tools joined with " > ". */
	key: string;
	/** Number of DISTINCT runs the sequence occurred in. */
	support: number;
	/** The distinct run ids supporting the pattern (evidence citations). */
	supportRunIds: string[];
}

/** Deterministic human-readable pattern key. */
export function toolSequenceKey(tools: readonly string[]): string {
	return tools.join(KEY_DELIMITER);
}

/**
 * Deterministic short hash of a pattern key (FNV-1a, 8 hex chars) — used in
 * proposal titles/tags so re-mining the same routine is exactly detectable.
 */
export function toolSequenceHash(tools: readonly string[]): string {
	const key = toolSequenceKey(tools);
	let hash = 0x811c9dc5;
	for (let i = 0; i < key.length; i++) {
		hash ^= key.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Whether `inner` occurs as a CONTIGUOUS subsequence of `outer`. */
function isContiguousSubsequence(
	inner: readonly string[],
	outer: readonly string[],
): boolean {
	if (inner.length > outer.length) return false;
	const paddedOuter = `${KEY_DELIMITER}${toolSequenceKey(outer)}${KEY_DELIMITER}`;
	const paddedInner = `${KEY_DELIMITER}${toolSequenceKey(inner)}${KEY_DELIMITER}`;
	return paddedOuter.includes(paddedInner);
}

/**
 * Mine recurring contiguous tool-call sequences across runs.
 *
 * Recurrence criteria (all mechanical):
 * - contiguous window of `minLength..maxLength` tools within one run;
 * - a pattern counts AT MOST ONCE per run (support = distinct runs);
 * - `support >= minSupport` (default 3);
 * - at least `minDistinctTools` distinct tool names (default 2) — kills
 *   degenerate single-tool repetition;
 * - maximality: a qualifying pattern contained in a longer qualifying pattern
 *   with equal-or-higher support is dropped (the longer routine subsumes it;
 *   a shorter pattern survives only when it has STRICTLY more support).
 *
 * Output is deterministically ordered: support desc, length desc, key asc.
 */
export function mineToolSequencePatterns(
	runs: readonly RunToolSequence[],
	options: MineOptions = {},
): MinedToolSequencePattern[] {
	const minSupport = Math.max(options.minSupport ?? DEFAULT_MIN_SUPPORT, 1);
	const minLength = Math.max(
		options.minLength ?? DEFAULT_MIN_SEQUENCE_LENGTH,
		2,
	);
	const maxLength = Math.max(
		options.maxLength ?? DEFAULT_MAX_SEQUENCE_LENGTH,
		minLength,
	);
	const minDistinctTools = Math.max(
		options.minDistinctTools ?? DEFAULT_MIN_DISTINCT_TOOLS,
		1,
	);

	const byKey = new Map<string, { tools: string[]; runIds: Set<string> }>();
	for (const run of runs) {
		if (!run.runId || run.tools.length < minLength) continue;
		const seenInRun = new Set<string>();
		for (let start = 0; start < run.tools.length; start++) {
			const windowMax = Math.min(maxLength, run.tools.length - start);
			for (let length = minLength; length <= windowMax; length++) {
				const tools = run.tools.slice(start, start + length);
				const key = toolSequenceKey(tools);
				if (seenInRun.has(key)) continue;
				seenInRun.add(key);
				let entry = byKey.get(key);
				if (!entry) {
					entry = { tools, runIds: new Set() };
					byKey.set(key, entry);
				}
				entry.runIds.add(run.runId);
			}
		}
	}

	const qualifying: MinedToolSequencePattern[] = [];
	for (const [key, entry] of byKey) {
		if (entry.runIds.size < minSupport) continue;
		if (new Set(entry.tools).size < minDistinctTools) continue;
		qualifying.push({
			tools: entry.tools,
			key,
			support: entry.runIds.size,
			supportRunIds: [...entry.runIds].sort(),
		});
	}

	const maximal = qualifying.filter(
		(pattern) =>
			!qualifying.some(
				(other) =>
					other.key !== pattern.key &&
					other.tools.length > pattern.tools.length &&
					other.support >= pattern.support &&
					isContiguousSubsequence(pattern.tools, other.tools),
			),
	);

	return maximal.sort(
		(a, b) =>
			b.support - a.support ||
			b.tools.length - a.tools.length ||
			a.key.localeCompare(b.key),
	);
}
