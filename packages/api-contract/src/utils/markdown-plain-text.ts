import { searchPhraseMatcher } from "@tedix/api-contract/utils/search-words";

/**
 * One line of agent Markdown as plain text, for titles such as a
 * decision-capture Interaction subject: block markers, emphasis, code ticks and
 * link syntax go, code-span text stays verbatim, whitespace collapses. The CLI
 * and the API's create path apply it; Tedix OS still applies it to rows stored
 * before the API did (Work 37410d0e).
 *
 * The input is agent-written, so link and autolink syntax is removed by
 * single-pass scans rather than regexes whose unbounded classes backtrack
 * quadratically on text such as a long run of `[` without a closing `]`.
 */
export function markdownLineToPlainText(line: string): string {
	const leading =
		// `text` is already whitespace-collapsed and trimmed, so a single space
		// is the only separator left; no `\s` class, nothing to backtrack over.
		/^(?:#{1,6}(?= |$)|>|[-*+](?= )|\d{1,3}[.)](?= )|\[[ xX]\](?= )) ?/;
	let text = line.replace(/\s+/g, " ").trim();
	while (leading.test(text)) text = text.replace(leading, "");
	// Code spans keep their text verbatim; emphasis is only stripped outside them.
	const joined = text
		.replace(/ #+$/, "")
		.split(/(`+[^`]*`+)/)
		.map((part, index) =>
			index % 2
				? part.replace(/`+/g, "")
				: stripAutolinks(stripLinks(part))
						.replace(/(^|\W)__(?=\S)([^_]*?\S)__(?=\W|$)/g, "$1$2")
						.replace(/\*\*|~~|`+/g, "")
						.replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?=[^\w*]|$)/g, "$1$2")
						.replace(/(^|\W)_(?=\S)([^_]*?\S)_(?=\W|$)/g, "$1$2"),
		)
		.join("")
		.replace(/\s+/g, " ")
		.trim();
	return trimDecoration(joined);
}

/** Strips leading and trailing decoration characters in one pass, with no anchored regex to rescan a long run. */
function trimDecoration(text: string): string {
	const decoration = " *_#>-";
	let start = 0;
	let end = text.length;
	while (start < end && decoration.includes(text[start]!)) start += 1;
	while (end > start && decoration.includes(text[end - 1]!)) end -= 1;
	return text.slice(start, end);
}

/** `[text](target)` and `![alt](target)` become `text`; the same matches as `/!?\[([^\]]*)\]\([^)]*\)/g`, found in one pass. */
function stripLinks(text: string): string {
	let out = "";
	let from = 0;
	for (;;) {
		const open = text.indexOf("[", from);
		if (open < 0) break;
		const close = text.indexOf("]", open + 1);
		if (close < 0) break;
		if (text[close + 1] !== "(") {
			// No `[` before this `]` can start a link either.
			out += text.slice(from, close + 1);
			from = close + 1;
			continue;
		}
		const end = text.indexOf(")", close + 2);
		if (end < 0) break;
		const start = open > from && text[open - 1] === "!" ? open - 1 : open;
		out += text.slice(from, start) + text.slice(open + 1, close);
		from = end + 1;
	}
	return out + text.slice(from);
}

/** `<https://…>` loses its angle brackets; the same matches as `/<(https?:\/\/[^>\s]+)>/g`, found in one pass. */
function stripAutolinks(text: string): string {
	let out = "";
	let from = 0;
	for (;;) {
		const open = text.indexOf("<http", from);
		if (open < 0) break;
		const scheme = text.startsWith("<https://", open)
			? 9
			: text.startsWith("<http://", open)
				? 8
				: 0;
		if (!scheme) {
			out += text.slice(from, open + 1);
			from = open + 1;
			continue;
		}
		let end = open + scheme;
		while (end < text.length && text[end] !== ">" && !/\s/.test(text[end]!))
			end += 1;
		if (end === open + scheme || text[end] !== ">") {
			// Every `<http` up to here runs into the same whitespace or line end.
			out += text.slice(from, end);
			from = end;
			continue;
		}
		out += text.slice(from, open) + text.slice(open + 1, end);
		from = end + 1;
	}
	return out + text.slice(from);
}

/** A readable excerpt, preferring a literal match over a recovered one. */
export function matchingChatSentence(
	text: string,
	query: string,
): string | undefined {
	const find = searchPhraseMatcher(query);
	let recovered: string | undefined;
	for (const line of text.split(/\r?\n/)) {
		const plain = markdownLineToPlainText(line);
		for (const sentence of plain.split(/(?<=[.!?])\s+/u)) {
			if (!sentence.trim()) continue;
			const match = find(sentence);
			if (!match) continue;
			const start = sentence.length > 420 ? Math.max(0, match.index - 90) : 0;
			const snippet =
				(start ? "…" : "") +
				sentence.slice(start, start + 420) +
				(sentence.length > start + 420 ? "…" : "");
			if (match.exact) return snippet;
			recovered ??= snippet;
		}
	}
	return recovered;
}
