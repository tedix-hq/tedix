/**
 * Reading an uploaded file's text in parts. A long file is never put in front
 * of the model whole: it would be sent again on every later step and could
 * alone fill the model's context. The model gets whole lines up to a fixed
 * size and the line to continue from, and can search for the lines it needs.
 */
import type { WorkspaceFileText } from "@tedix/api-contract/utils/workspace-file-text";

/**
 * Text that attached files may put into one message, shared between them.
 * It is the size of one tool result, so an attachment costs no more than a read.
 */
export const FILE_TEXT_INLINE_CHARS = 32 * 1024;
/** With less room than this left in a message, a file is named, not started. */
export const FILE_TEXT_MIN_INLINE_CHARS = 1_000;
/**
 * One read returns at most this much, counted as it is written into the tool
 * result (a line break or quote there takes two characters), so a part and
 * its line numbers always fit under the 32K tool result limit.
 */
export const FILE_TEXT_PART_CHARS = 28_000;
/** A search stops at this many matching lines and says where to go on. */
export const FILE_TEXT_SEARCH_MATCHES = 100;
/** Each matching line is shown as this many characters around the match. */
export const FILE_TEXT_SEARCH_LINE_CHARS = 240;

/**
 * How an answer shows where it comes from; the chat opens the PDF there. It
 * goes with a PDF's text, so a chat without one does not carry it.
 */
export const pdfPageRule = (outputId = "<outputId>") =>
	`Link each fact to its PDF page, for example [page 12](/outputs/${outputId}?page=12), using the last "## Page N" above it or the page of the search match. Name unreadable or partly read pages. In a comparison, leave unverified figures blank and explain why next to each affected field. Only say the file does not contain the answer if you could read the relevant pages. Do not guess or use text recognition.`;

export interface FileTextPart {
	text: string;
	startLine: number;
	endLine: number;
	totalLines: number;
	/** The line to continue from; null when the part reaches the end. */
	nextStartLine: number | null;
	/**
	 * Set when one line was too long to show whole: read the rest of it with
	 * startLine endLine and startChar nextStartChar.
	 */
	nextStartChar?: number;
	/** Set when one line was too long to show whole. */
	note?: string;
	/** The PDF page that `startLine` is on. */
	page?: number;
}

const PAGE_LINE = /^## Page (\d+)$/;

/** A read PDF starts with its first page's line; other files do not. */
export const hasPages = (lines: readonly string[]) =>
	PAGE_LINE.test(lines[0] ?? "");

/** The PDF page each line is on, or null for a file without page lines. */
function pageOfLine(lines: readonly string[]) {
	if (!hasPages(lines)) return null;
	return (index: number) => {
		for (let at = index; at >= 0; at -= 1) {
			const page = PAGE_LINE.exec(lines[at]!)?.[1];
			if (page) return { page: Number(page) };
		}
	};
}

/** A final line break does not start another line. */
export function fileTextLines(text: string): string[] {
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

const plainLength = (line: string) => line.length;
/** The length of a piece of text inside a JSON tool result. */
export const encodedLength = (line: string) => JSON.stringify(line).length - 2;

function wholeNumber(value: unknown, name: string): number | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		throw new Error(`${name} must be a whole number from 1`);
	return value;
}

/**
 * Whole lines from `startLine` (default 1), at most `lineCount` of them, that
 * fit in `maxChars`. `startChar` (default 1) starts the first line part way
 * through, to read on in a line too long for one part. A part always holds at
 * least one line: a first line too long to fit is cut, with a note giving its
 * length and the `nextStartChar` to read the rest of it from.
 */
export function readTextPart(
	lines: readonly string[],
	window: { startLine?: unknown; lineCount?: unknown; startChar?: unknown },
	maxChars: number,
	length: (line: string) => number = plainLength,
): FileTextPart {
	const total = lines.length;
	const first = wholeNumber(window.startLine, "startLine") ?? 1;
	const count = wholeNumber(window.lineCount, "lineCount") ?? total;
	const from = (wholeNumber(window.startChar, "startChar") ?? 1) - 1;
	if (total === 0 && first === 1 && from === 0)
		return {
			text: "",
			startLine: 1,
			endLine: 0,
			totalLines: 0,
			nextStartLine: null,
		};
	if (first > total)
		throw new Error(
			`startLine ${first} is past the end of the file, which has ${total} line${total === 1 ? "" : "s"}.`,
		);
	const limit = Math.min(total, first - 1 + count);
	const page = pageOfLine(lines)?.(first - 1);
	const line = lines[first - 1]!;
	if (from > 0 && from >= line.length)
		throw new Error(
			`startChar ${from + 1} is past the end of line ${first}, which has ${line.length} characters.`,
		);
	if (characterBoundary(line, from) !== from)
		throw new Error(
			`startChar ${from + 1} is inside a character of line ${first}; use the nextStartChar a read returned.`,
		);
	const head = line.slice(from);
	let chars = head.length > maxChars ? head.length : length(head);
	if (chars > maxChars) {
		// Escapes cost more than one character. Find the longest prefix that
		// fits, measuring only complete characters so the cost never decreases.
		let shown = 0;
		let high = Math.min(head.length, maxChars);
		while (shown < high) {
			const mid = Math.ceil((shown + high) / 2);
			const end = characterBoundary(head, mid);
			if (length(head.slice(0, end)) <= maxChars) shown = mid;
			else high = mid - 1;
		}
		shown = characterBoundary(head, shown);
		const end = from + shown;
		return {
			text: head.slice(0, shown),
			startLine: first,
			endLine: first,
			totalLines: total,
			nextStartLine: first < total ? first + 1 : null,
			nextStartChar: end + 1,
			note: `Line ${first} is ${line.length} characters long; only characters ${from + 1} to ${end} are shown. Read the rest of it with startLine ${first} and startChar ${end + 1}.`,
			...page,
		};
	}
	const shown = [head];
	let last = first;
	const newline = length("\n");
	while (last < limit) {
		const next = lines[last]!;
		// The line break that joins it counts too.
		if (chars + next.length + newline > maxChars) break;
		const cost = length(next) + newline;
		if (chars + cost > maxChars) break;
		shown.push(next);
		chars += cost;
		last += 1;
	}
	return {
		text: shown.join("\n"),
		startLine: first,
		endLine: last,
		totalLines: total,
		nextStartLine: last < total ? last + 1 : null,
		...page,
	};
}

/** Step back if the cut would split a surrogate pair. */
function characterBoundary(text: string, index: number) {
	return (text.codePointAt(index - 1) ?? 0) > 0xffff ? index - 1 : index;
}

/** Keep the match in view, even on a long line of generated code. */
export function matchExcerpt(
	line: string,
	at: number,
	queryLength: number,
	limit: number,
) {
	if (line.length <= limit) return line;
	const before = Math.max(0, Math.floor((limit - queryLength) / 2));
	const start = Math.max(0, Math.min(at - before, line.length - limit));
	const from = characterBoundary(line, start);
	const to = characterBoundary(line, from + limit);
	return `${from > 0 ? "…" : ""}${line.slice(from, to)}${to < line.length ? "…" : ""}`;
}

/** renderRun adds two spaces per line inside matches, then a comma and newline. */
export function matchChars(match: {
	line: number;
	text: string;
	path?: string;
	page?: number;
}) {
	const lines = Object.keys(match).length + 2;
	return JSON.stringify(match, null, 1).length + 2 * lines + 2;
}

export interface FileTextSearch {
	totalLines: number;
	/** `page` is the PDF page the line is on. */
	matches: Array<{ line: number; text: string; page?: number }>;
	/** Set when the search stopped early; search again from this line. */
	nextStartLine: number | null;
}

/** Lines that contain `query`, ignoring case, from `startLine` on. */
export function searchTextLines(
	lines: readonly string[],
	input: { query?: unknown; startLine?: unknown },
): FileTextSearch {
	if (typeof input.query !== "string" || !input.query.trim())
		throw new Error("A search needs text");
	const query = input.query.toLowerCase();
	const first = wholeNumber(input.startLine, "startLine") ?? 1;
	const matches: FileTextSearch["matches"] = [];
	const page = pageOfLine(lines);
	let remaining = FILE_TEXT_PART_CHARS;
	for (let index = first - 1; index < lines.length; index += 1) {
		const line = lines[index]!;
		const at = line.toLowerCase().indexOf(query);
		if (at < 0) continue;
		const match = {
			line: index + 1,
			text: matchExcerpt(line, at, query.length, FILE_TEXT_SEARCH_LINE_CHARS),
			...page?.(index),
		};
		remaining -= matchChars(match);
		if (remaining < 0 || matches.length === FILE_TEXT_SEARCH_MATCHES)
			return { totalLines: lines.length, matches, nextStartLine: index + 1 };
		matches.push(match);
	}
	return { totalLines: lines.length, matches, nextStartLine: null };
}

/** Why a file has no text to read, in words the model can pass on. */
export function fileTextUnavailable(stored: WorkspaceFileText | null): string {
	switch (stored?.status) {
		case "no_text":
			if (stored.pdfPageCount === 1)
				return "Page 1 of this PDF has no readable text. Chat cannot read text from scanned pages.";
			if (stored.pdfPageCount)
				return `Pages 1–${stored.pdfPageCount} of this PDF have no readable text. Chat cannot read text from scanned pages.`;
			return "This PDF has no readable text on any page. Page numbers are unavailable. Chat cannot read text from scanned pages.";
		case "unsupported":
			return "This file has no text to read here. Plain text, Markdown, JSON, code and config files, spreadsheets (CSV, XLSX), Word (DOCX), PowerPoint (PPTX) and PDF files can be read; images, video and other files that are not text cannot.";
		case "too_large":
			return "This file exceeded the text reading limit when it was added. Try adding it again if the limit has increased, or split the file into smaller parts.";
		case "not_allowed":
			return "This PDF's text cannot be read here: the organization's data location rules do not allow the conversion.";
		case "no_converter":
			return "This PDF's text cannot be read here: nothing that reads PDF text is set up or available for this organization now. An organization owner can check Settings > Providers; after that, add the file again.";
		case "failed":
			return "The text of this file could not be read. The file may be damaged or protected.";
		default:
			return "The whole text of this file was not kept when it was uploaded, so it cannot be read in parts here. Ask the person to upload the file again.";
	}
}
