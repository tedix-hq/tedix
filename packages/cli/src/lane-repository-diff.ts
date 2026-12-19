import type { LaneDiffHunk } from "./lane-repository-inspection-types";

const MAX_HUNKS = 200;
const MAX_HUNK_LINES = 2_000;

export function parseUnifiedDiff(raw: string): {
	hunks: LaneDiffHunk[];
	truncationReasons: Array<"hunk_limit" | "line_limit">;
} {
	const hunks: LaneDiffHunk[] = [];
	const truncationReasons: Array<"hunk_limit" | "line_limit"> = [];
	let current: LaneDiffHunk | undefined;
	let oldLine = 0;
	let newLine = 0;
	let lineCount = 0;
	for (const line of raw.split("\n")) {
		if (line.startsWith("diff --git ")) {
			current = undefined;
			continue;
		}
		const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (header) {
			if (hunks.length >= MAX_HUNKS) {
				truncationReasons.push("hunk_limit");
				break;
			}
			oldLine = Number(header[1]);
			newLine = Number(header[3]);
			current = {
				header: line,
				oldStart: oldLine,
				oldLines: Number(header[2] ?? "1"),
				newStart: newLine,
				newLines: Number(header[4] ?? "1"),
				lines: [],
			};
			hunks.push(current);
			continue;
		}
		if (!current) continue;
		if (lineCount >= MAX_HUNK_LINES) {
			truncationReasons.push("line_limit");
			break;
		}
		if (line.startsWith("+")) {
			current.lines.push({
				kind: "addition",
				content: line.slice(1),
				oldLine: null,
				newLine: newLine++,
			});
		} else if (line.startsWith("-")) {
			current.lines.push({
				kind: "deletion",
				content: line.slice(1),
				oldLine: oldLine++,
				newLine: null,
			});
		} else if (line.startsWith(" ")) {
			current.lines.push({
				kind: "context",
				content: line.slice(1),
				oldLine: oldLine++,
				newLine: newLine++,
			});
		} else if (line.startsWith("\\")) {
			current.lines.push({
				kind: "meta",
				content: line,
				oldLine: null,
				newLine: null,
			});
			continue;
		} else {
			continue;
		}
		lineCount += 1;
	}
	return { hunks, truncationReasons };
}
