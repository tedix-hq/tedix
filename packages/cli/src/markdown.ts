import {
	bold,
	dim,
	isTableSeparator,
	renderInline,
	renderTable,
	splitTableRow,
	underline,
} from "./markdown-format";
import { type ColorMode, stripControlChars } from "./terminal";
import { accentDim } from "./theme";

export {
	displayWidth,
	fitTableWidths,
	renderInline,
	truncateToWidth,
} from "./markdown-format";

const FENCE_RE = /^\s*```/;
const HEADER_RE = /^(#{1,6})\s+(.*)$/;
const HR_RE = /^\s*([-*_])\1{2,}\s*$/;
const BULLET_RE = /^(\s*)[-*+]\s+(.*)$/;
const NUMBERED_RE = /^(\s*)(\d+)[.)]\s+(.*)$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;

/**
 * Render line-oriented markdown to ANSI for terminal display. Returns the
 * original text verbatim when color is disabled (pipes / --json / NO_COLOR).
 *
 * `termWidth` controls the maximum line width for table rendering. When omitted
 * it reads `process.stdout.columns` (defaulting to 80 when undefined or 0).
 * Pass an explicit value in tests to avoid TTY dependency.
 */
export function renderMarkdown(
	text: string,
	mode: ColorMode,
	termWidth?: number,
): string {
	if (!text) return text;
	// Color disabled (--json / NO_COLOR / non-TTY pipe) → return verbatim so
	// machine consumers and redirects see the raw markdown untransformed.
	if (!mode.enabled) return text;
	// Sanitize at the render boundary: strip terminal-injection vectors from
	// untrusted answer text before any parsing or TTY output.
	const safe = stripControlChars(text);
	const lines = safe.replace(/\r\n/g, "\n").split("\n");
	const out: string[] = [];
	let inCode = false;
	// Resolve terminal width once per render call (avoid repeated property reads).
	const tw =
		termWidth !== undefined && termWidth > 0
			? termWidth
			: (process.stdout.columns ?? 0) > 0
				? (process.stdout.columns ?? 80)
				: 80;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		if (FENCE_RE.test(line)) {
			// Frame the block: a labelled top border (with the language from the
			// info string) on open, a closing border on close. The ``` marker
			// line itself is replaced by the border.
			if (!inCode) {
				const lang = line.replace(FENCE_RE, "").trim();
				out.push(accentDim(lang ? `┌─ ${lang}` : "┌─", mode));
			} else {
				out.push(accentDim("└─", mode));
			}
			inCode = !inCode;
			continue;
		}
		if (inCode) {
			// Preserve code verbatim behind a sage left gutter.
			out.push(`${accentDim("│", mode)} ${line}`);
			continue;
		}

		// GFM pipe table: a |-bearing header row immediately followed by a |---|
		// separator. Consume the whole block and render it column-aligned.
		if (line.includes("|") && isTableSeparator(lines[i + 1] ?? "")) {
			const tableHeader = splitTableRow(line);
			const body: string[][] = [];
			let j = i + 2;
			while (
				j < lines.length &&
				(lines[j] ?? "").includes("|") &&
				!FENCE_RE.test(lines[j] ?? "")
			) {
				body.push(splitTableRow(lines[j] ?? ""));
				j++;
			}
			out.push(...renderTable(tableHeader, body, mode, tw));
			i = j - 1;
			continue;
		}

		const header = HEADER_RE.exec(line);
		if (header) {
			const level = (header[1] ?? "").length;
			const body = renderInline((header[2] ?? "").trim(), mode);
			// h1/h2 bold+underline, deeper headers just bold.
			out.push(
				level <= 2 ? bold(underline(body, mode), mode) : bold(body, mode),
			);
			continue;
		}

		if (HR_RE.test(line)) {
			out.push(dim("─".repeat(40), mode));
			continue;
		}

		const quote = QUOTE_RE.exec(line);
		if (quote) {
			out.push(
				`${dim("│", mode)} ${dim(renderInline(quote[1] ?? "", mode), mode)}`,
			);
			continue;
		}

		const bullet = BULLET_RE.exec(line);
		if (bullet) {
			out.push(
				`${bullet[1] ?? ""}${accentDim("•", mode)} ${renderInline(bullet[2] ?? "", mode)}`,
			);
			continue;
		}

		const numbered = NUMBERED_RE.exec(line);
		if (numbered) {
			out.push(
				`${numbered[1] ?? ""}${accentDim(`${numbered[2] ?? ""}.`, mode)} ${renderInline(numbered[3] ?? "", mode)}`,
			);
			continue;
		}

		out.push(renderInline(line, mode));
	}

	return out.join("\n");
}
