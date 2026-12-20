// Derived from the MIT-licensed state API in Cloudflare Shell 0.4.3.
// Copyright (c) 2025 Cloudflare, Inc. See LICENSE in this directory.
const MAX_DIFF_LINES = 10_000;

export function diffContent(
	current: string,
	next: string,
	labelA: string,
	labelB: string,
): string {
	const linesA = current.split("\n").length;
	const linesB = next.split("\n").length;
	if (linesA > MAX_DIFF_LINES || linesB > MAX_DIFF_LINES) {
		throw new Error(
			`EFBIG: content too large for diff (max ${MAX_DIFF_LINES} lines)`,
		);
	}

	return unifiedDiff(current, next, labelA, labelB);
}

function unifiedDiff(
	before: string,
	after: string,
	labelBefore: string,
	labelAfter: string,
	contextLines = 3,
): string {
	if (before === after) {
		return "";
	}

	const linesBefore = before.split("\n");
	const linesAfter = after.split("\n");
	const edits = myersDiff(linesBefore, linesAfter);
	return formatUnified(
		edits,
		linesBefore,
		linesAfter,
		labelBefore,
		labelAfter,
		contextLines,
	);
}

type Edit = {
	type: "keep" | "delete" | "insert";
	lineA: number;
	lineB: number;
};

function myersDiff(before: string[], after: string[]): Edit[] {
	const n = before.length;
	const m = after.length;
	const max = n + m;
	const offset = max;
	const vector = new Int32Array(2 * max + 1);
	vector.fill(-1);
	vector[offset + 1] = 0;

	const trace: Int32Array[] = [];

	outer: for (let d = 0; d <= max; d++) {
		trace.push(vector.slice());
		for (let k = -d; k <= d; k += 2) {
			let x: number;
			if (
				k === -d ||
				(k !== d && vector[offset + k - 1]! < vector[offset + k + 1]!)
			) {
				x = vector[offset + k + 1]!;
			} else {
				x = vector[offset + k - 1]! + 1;
			}

			let y = x - k;
			while (x < n && y < m && before[x] === after[y]) {
				x++;
				y++;
			}

			vector[offset + k] = x;
			if (x >= n && y >= m) {
				break outer;
			}
		}
	}

	const edits: Edit[] = [];
	let x = n;
	let y = m;

	for (let d = trace.length - 1; d >= 0; d--) {
		const previous = trace[d]!;
		const k = x - y;
		let previousK: number;
		if (
			k === -d ||
			(k !== d && previous[offset + k - 1]! < previous[offset + k + 1]!)
		) {
			previousK = k + 1;
		} else {
			previousK = k - 1;
		}

		const previousX = previous[offset + previousK]!;
		const previousY = previousX - previousK;

		while (x > previousX && y > previousY) {
			x--;
			y--;
			edits.push({ type: "keep", lineA: x, lineB: y });
		}

		if (d > 0) {
			if (x === previousX) {
				edits.push({ type: "insert", lineA: x, lineB: y - 1 });
				y--;
			} else {
				edits.push({ type: "delete", lineA: x - 1, lineB: y });
				x--;
			}
		}
	}

	edits.reverse();
	return edits;
}

function formatUnified(
	edits: Edit[],
	before: string[],
	after: string[],
	labelBefore: string,
	labelAfter: string,
	contextLines: number,
): string {
	const output: string[] = [`--- ${labelBefore}`, `+++ ${labelAfter}`];
	const changes: number[] = [];
	for (let index = 0; index < edits.length; index++) {
		if (edits[index]!.type !== "keep") {
			changes.push(index);
		}
	}

	if (changes.length === 0) {
		return "";
	}

	let changeIndex = 0;
	while (changeIndex < changes.length) {
		let start = Math.max(0, changes[changeIndex]! - contextLines);
		let end = Math.min(edits.length - 1, changes[changeIndex]! + contextLines);

		let nextChange = changeIndex + 1;
		while (
			nextChange < changes.length &&
			changes[nextChange]! - contextLines <= end + 1
		) {
			end = Math.min(edits.length - 1, changes[nextChange]! + contextLines);
			nextChange++;
		}

		const hunkLines: string[] = [];
		let countBefore = 0;
		let countAfter = 0;
		const startBefore = edits[start]!.lineA;
		const startAfter = edits[start]!.lineB;

		for (let idx = start; idx <= end; idx++) {
			const edit = edits[idx]!;
			if (edit.type === "keep") {
				hunkLines.push(` ${before[edit.lineA]}`);
				countBefore++;
				countAfter++;
			} else if (edit.type === "delete") {
				hunkLines.push(`-${before[edit.lineA]}`);
				countBefore++;
			} else {
				hunkLines.push(`+${after[edit.lineB]}`);
				countAfter++;
			}
		}

		output.push(
			`@@ -${startBefore + 1},${countBefore} +${startAfter + 1},${countAfter} @@`,
		);
		output.push(...hunkLines);
		changeIndex = nextChange;
	}

	return output.join("\n");
}
