// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.
import { ChangeSet, Text } from "@codemirror/state";
import fastDiff from "fast-diff";

/**
 * A text edit: ChangeSet's compact JSON form. A `TextChange` is a sequence of sections covering
 * the *entire* original text -- a bare number retains that many UTF-16 code units, and
 * `[deletedLength, ...insertedLines]` replaces `deletedLength` units with the given lines (joined
 * by "\n"; a one-element array is a pure deletion). Because sections tile the whole text, the
 * change carries its exact before- and after-lengths by construction.
 *
 * Example: `[2, [2, "ab"], 3]` keeps 2 units, replaces the next 2 with "ab", and keeps the final
 * 3 -- valid only against a text of exactly 7 UTF-16 code units.
 */
export type TextChange = (number | [number, ...string[]])[];

// Parses a (schema-valid) TextChange into a ChangeSet. fromJSON also throws on malformed input,
// making every consumer of an unvalidated change fail closed.
export function toChangeSet(change: TextChange): ChangeSet {
	return ChangeSet.fromJSON(change);
}

// Text round-trips all line-separator exotica losslessly: only "\n" is treated as a line boundary,
// so "\r", "\r\n", U+2028, U+2029, and NUL stay inside their lines.
export function applyTextChange(text: string, change: TextChange): string {
	return toChangeSet(change)
		.apply(Text.of(text.split("\n")))
		.toString();
}

// Folds fast-diff's edit script ([kind, text] runs over the whole strings) into ChangeSet change
// specs in original coordinates, merging each adjacent delete/insert run into a single
// replacement. fast-diff never splits surrogate pairs (verified by fuzz tests), so the resulting
// boundaries always pass validateCodeChangeContent.
export function diffTextChange(before: string, after: string): TextChange {
	const specs: { from: number; to: number; insert?: string }[] = [];
	const diffs = boundedDiff(before, after);
	let pos = 0;
	for (let i = 0; i < diffs.length; i++) {
		const [kind, text] = diffs[i]!;
		if (kind === fastDiff.EQUAL) {
			pos += text.length;
			continue;
		}
		// Pair a delete with an immediately following insert (or vice versa) as one replacement.
		let deleted = kind === fastDiff.DELETE ? text : "";
		let inserted = kind === fastDiff.INSERT ? text : "";
		const next = diffs[i + 1];
		if (next !== undefined && next[0] !== fastDiff.EQUAL && next[0] !== kind) {
			if (next[0] === fastDiff.DELETE) deleted = next[1];
			else inserted = next[1];
			i++;
		}
		specs.push({ from: pos, to: pos + deleted.length, insert: inserted });
		pos += deleted.length;
	}
	// The explicit "\n" line separator matters: ChangeSet.of's default splits inserted strings on
	// /\r\n?|\n/ and Text rejoins lines with "\n", which would corrupt content containing bare
	// "\r" -- and the room stores text exactly, so a normalized separator desynchronizes every
	// replica's offsets from the stored bytes.
	return ChangeSet.of(specs, before.length, "\n").toJSON();
}

/**
 * The most characters (or line tokens) one fast-diff call may compare. fast-diff is Myers'
 * O((N+M)·D) without diff-match-patch's deadline, so two large, mostly different texts -- a saved
 * deck with new images against an older draft -- ran for minutes; in the room that reset the
 * Durable Object before it answered, and the recovery offer never got a reply.
 */
const DIFF_COMPARE_LIMIT = 10_000;
// Charge the worst-case squared input size across line matching and all refinements,
// so many individually bounded hunks cannot monopolize the room's CPU.
const DIFF_WORK_LIMIT = 1_000_000;

type DiffRun = [number, string];

/**
 * fast-diff's edit script, with bounded work. The common prefix and suffix are kept; a small
 * differing middle diffs by character. A large one diffs by line and refines small replaced hunks
 * within a shared work budget; exhausted work or too many lines uses replacement. Every path is a
 * correct script for (before, after) -- only minimality is traded -- and no boundary splits a
 * surrogate pair: lines end at "\n", and a trimmed middle never starts or ends inside a pair.
 */
function boundedDiff(before: string, after: string): DiffRun[] {
	const [prefix, removed, inserted, suffix] = splitAffixes(before, after);
	let remaining = DIFF_WORK_LIMIT;
	const compare = (left: string, right: string): DiffRun[] => {
		const cost = (left.length + right.length) ** 2;
		if (cost > remaining) return replacement(left, right);
		remaining -= cost;
		return fastDiff(left, right);
	};
	const runs: DiffRun[] = [];
	if (prefix) runs.push([fastDiff.EQUAL, prefix]);
	runs.push(
		...(removed.length + inserted.length <= DIFF_COMPARE_LIMIT
			? compare(removed, inserted)
			: diffLines(removed, inserted, compare)),
	);
	if (suffix) runs.push([fastDiff.EQUAL, suffix]);
	return runs;
}

function diffLines(
	before: string,
	after: string,
	compare: (left: string, right: string) => DiffRun[],
): DiffRun[] {
	const lines: string[] = [];
	const codes = new Map<string, string>();
	const encode = (text: string): string | null => {
		let encoded = "";
		for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
			let code = codes.get(line);
			if (code === undefined) {
				// One UTF-16 unit per distinct line, below the surrogate range.
				if (lines.length >= 0xd800) return null;
				code = String.fromCharCode(lines.length);
				codes.set(line, code);
				lines.push(line);
			}
			encoded += code;
		}
		return encoded;
	};
	const left = encode(before);
	const right = left === null ? null : encode(after);
	if (
		left === null ||
		right === null ||
		left.length + right.length > DIFF_COMPARE_LIMIT
	) {
		return replacement(before, after);
	}
	const lineRuns = compare(left, right).map(([kind, text]): DiffRun => [
		kind,
		Array.from(text, (code) => lines[code.charCodeAt(0)]!).join(""),
	]);
	const runs: DiffRun[] = [];
	for (let i = 0; i < lineRuns.length; i++) {
		const run = lineRuns[i]!;
		const next = lineRuns[i + 1];
		if (run[0] === fastDiff.DELETE && next?.[0] === fastDiff.INSERT) {
			const [prefix, removed, inserted, suffix] = splitAffixes(run[1], next[1]);
			if (prefix) runs.push([fastDiff.EQUAL, prefix]);
			runs.push(
				...(removed.length + inserted.length <= DIFF_COMPARE_LIMIT
					? compare(removed, inserted)
					: replacement(removed, inserted)),
			);
			if (suffix) runs.push([fastDiff.EQUAL, suffix]);
			i++;
		} else {
			runs.push(run);
		}
	}
	return runs;
}

function replacement(removed: string, inserted: string): DiffRun[] {
	const runs: DiffRun[] = [];
	if (removed) runs.push([fastDiff.DELETE, removed]);
	if (inserted) runs.push([fastDiff.INSERT, inserted]);
	return runs;
}

/** [common prefix, before's middle, after's middle, common suffix], cut on code-point boundaries. */
function splitAffixes(
	before: string,
	after: string,
): [string, string, string, string] {
	const shorter = Math.min(before.length, after.length);
	let prefix = 0;
	while (
		prefix < shorter &&
		before.charCodeAt(prefix) === after.charCodeAt(prefix)
	) {
		prefix++;
	}
	if (prefix > 0 && isHighSurrogate(before.charCodeAt(prefix - 1))) prefix--;
	let suffix = 0;
	while (
		suffix < shorter - prefix &&
		before.charCodeAt(before.length - 1 - suffix) ===
			after.charCodeAt(after.length - 1 - suffix)
	) {
		suffix++;
	}
	if (suffix > 0 && isLowSurrogate(before.charCodeAt(before.length - suffix))) {
		suffix--;
	}
	return [
		before.slice(0, prefix),
		before.slice(prefix, before.length - suffix),
		after.slice(prefix, after.length - suffix),
		before.slice(before.length - suffix),
	];
}

// Whether position `pos` in `text` is a code-point boundary, i.e. does not fall between the halves
// of a surrogate pair.
export function isCodePointBoundary(text: string, pos: number): boolean {
	if (pos <= 0 || pos >= text.length) return true;
	return !(
		isHighSurrogate(text.charCodeAt(pos - 1)) &&
		isLowSurrogate(text.charCodeAt(pos))
	);
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code < 0xdc00;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code < 0xe000;
}

// Whether `text` contains an unpaired UTF-16 surrogate half.
export function hasLoneSurrogate(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (isHighSurrogate(code)) {
			if (i + 1 >= text.length || !isLowSurrogate(text.charCodeAt(i + 1))) {
				return true;
			}
			i++; // Skip the low half of a well-formed pair.
		} else if (isLowSurrogate(code)) {
			return true;
		}
	}
	return false;
}
