import { oneLine } from "@tedix/worker-kit/text";
import { graphemes } from "./composer-graphemes";

/** Terminal color capability shared by formatting and markdown rendering. */
export interface ColorMode {
	enabled: boolean;
}

const ESC = "\\u001b";
const BEL = "\\u0007";
const ESC_SEQUENCE_RE = new RegExp(
	`${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|P[^${ESC}]*${ESC}\\\\|[@-Z\\\\-_]|${ESC})`,
	"g",
);
const C0_CONTROL_RE = new RegExp(
	`[${"\\u0000-\\u0008"}\\u000b-\\u001f\\u007f]`,
	"g",
);

/** Remove terminal escape sequences and unsafe C0 bytes from untrusted text. */
export function stripControlChars(text: string): string {
	return text.replace(ESC_SEQUENCE_RE, "").replace(C0_CONTROL_RE, "");
}

/** Untrusted text as one safe terminal line, cut to `limit` with "…". */
export function terminalLine(text: string, limit?: number): string {
	return oneLine(stripControlChars(text), limit);
}

/** Wrap plain text at word boundaries, splitting long words by grapheme width. */
export function wrapDisplay(text: string, width: number): string[] {
	const lines: string[] = [];
	let line = "";
	let lineWidth = 0;
	for (const word of text.split(/\s+/)) {
		if (!word) continue;
		const wordWidth = Bun.stringWidth(word);
		if (line && lineWidth + 1 + wordWidth <= width) {
			line += ` ${word}`;
			lineWidth += 1 + wordWidth;
			continue;
		}
		if (line) lines.push(line);
		line = word;
		lineWidth = wordWidth;
		if (wordWidth <= width) continue;
		line = "";
		lineWidth = 0;
		for (const char of graphemes(word)) {
			const charWidth = Bun.stringWidth(char);
			if (line && lineWidth + charWidth > width) {
				lines.push(line);
				line = "";
				lineWidth = 0;
			}
			line += char;
			lineWidth += charWidth;
		}
	}
	if (line || lines.length === 0) lines.push(line);
	return lines;
}
