import { unwrapMcpContent } from "./chat-mcp-content";

/** JSON shorter than this stays inline; it reads fine as text. */
const INLINE_JSON_MIN_LENGTH = 80;

type ChatTextSegment =
	| { kind: "text"; text: string }
	| { kind: "json"; raw: string; value: unknown }
	| { kind: "mcp_text"; raw: string; text: string };

/**
 * Index valid JSON values from right to left, so each container can reuse the
 * ends of its children and each item can reuse the rest of its list. Starting
 * at every offset lets us still find a complete payload inside broken prose
 * or unfinished JSON, without rescanning the same suffix.
 */
function jsonValueEnds(text: string): Uint32Array {
	const valueEnds = new Uint32Array(text.length);
	const listEnds = new Uint32Array(text.length);
	const stringEnds = new Uint32Array(text.length + 1);
	const nextToken = new Uint32Array(text.length + 1);
	nextToken[text.length] = text.length;
	const escape = /\\(?:["\\/bfnrt]|u[\da-fA-F]{4})/y;
	const primitive =
		/(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;

	for (let index = text.length - 1; index >= 0; index -= 1) {
		const char = text[index]!;
		const after = nextToken[index + 1]!;
		nextToken[index] =
			char === " " || char === "\t" || char === "\r" || char === "\n"
				? after
				: index;

		// String contents may be reached from different opening quotes in
		// malformed text. Cache their ends too, including escaped quotes.
		if (char === '"') stringEnds[index] = index + 1;
		else if (char === "\\") {
			escape.lastIndex = index;
			if (escape.test(text)) stringEnds[index] = stringEnds[escape.lastIndex]!;
		} else if (char.charCodeAt(0) >= 32) {
			stringEnds[index] = stringEnds[index + 1]!;
		}

		let end = 0;
		if (char === '"') {
			end = stringEnds[index + 1]!;
		} else if (char === "{" || char === "[") {
			const close = char === "{" ? "}" : "]";
			const listEnd = listEnds[after];
			if (text[after] === close) end = after + 1;
			else if (listEnd && text[listEnd - 1] === close) end = listEnd;
		} else if (
			(char === "-" ||
				(char >= "0" && char <= "9") ||
				char === "t" ||
				char === "f" ||
				char === "n") &&
			/[[,:\t\n\r ]/.test(text[index - 1] ?? "")
		) {
			// Only scan numbers where a value can begin, never at every
			// digit in a run. The separator check below rejects partial tokens.
			primitive.lastIndex = index;
			if (primitive.test(text)) end = primitive.lastIndex;
		}
		if (!end) continue;
		valueEnds[index] = end;

		let separator = nextToken[end]!;
		let close = "]";
		if (char === '"' && text[separator] === ":") {
			const memberValueEnd = valueEnds[nextToken[separator + 1]!];
			if (!memberValueEnd) continue;
			separator = nextToken[memberValueEnd]!;
			close = "}";
		}
		if (text[separator] === close) listEnds[index] = separator + 1;
		else if (text[separator] === ",") {
			const rest = listEnds[nextToken[separator + 1]!];
			if (rest && text[rest - 1] === close) listEnds[index] = rest;
		}
	}
	return valueEnds;
}

/** Ranges of fenced (```) and inline (`) code, which stay markdown. */
function codeRanges(text: string): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	const pattern = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
	for (const match of text.matchAll(pattern)) {
		ranges.push([match.index, match.index + match[0].length]);
	}
	return ranges;
}

/**
 * Split assistant text into prose and embedded JSON. Only a balanced, valid
 * JSON object or array of at least `minLength` characters, outside code
 * spans, becomes its own segment; everything else stays text. Text with no
 * such payload comes back as one segment equal to the input.
 */
export function splitJsonSegments(
	text: string,
	minLength: number = INLINE_JSON_MIN_LENGTH,
): ChatTextSegment[] {
	if (!/[[{]/.test(text)) return [{ kind: "text", text }];

	const segments: ChatTextSegment[] = [];
	const code = codeRanges(text);
	const valueEnds = jsonValueEnds(text);
	let codeIndex = 0;
	let cursor = 0;
	let index = 0;
	while (index < text.length) {
		const char = text[index];
		if (char !== "{" && char !== "[") {
			index += 1;
			continue;
		}
		while (code[codeIndex] && code[codeIndex]![1] <= index) codeIndex += 1;
		const fence = code[codeIndex];
		if (fence && index >= fence[0]) {
			index = fence[1];
			continue;
		}
		const end = valueEnds[index]!;
		if (!end || end - index < minLength) {
			index += 1;
			continue;
		}
		const raw = text.slice(index, end);
		const value: unknown = JSON.parse(raw);
		if (index > cursor) {
			segments.push({ kind: "text", text: text.slice(cursor, index) });
		}
		const mcpText = unwrapMcpContent(value);
		segments.push(
			mcpText === null
				? { kind: "json", raw, value }
				: { kind: "mcp_text", raw, text: mcpText },
		);
		cursor = end;
		index = end;
	}
	if (cursor < text.length) {
		segments.push({ kind: "text", text: text.slice(cursor) });
	}
	return segments.length ? segments : [{ kind: "text", text }];
}
