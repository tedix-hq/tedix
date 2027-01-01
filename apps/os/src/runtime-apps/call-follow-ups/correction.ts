import type {
	OsRichTextDocument,
	OsRichTextNode,
} from "@tedix/api-contract/schemas/os-output-document";

type TextRun = OsRichTextNode & { text: string };
type Change = { before: string; after: string };

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const nameCharacters = "[\\p{L}\\p{M}\\p{N}_]";

export function nameMatcher(name: string, replacement: string) {
	const whole = (pattern: string) =>
		`(?<!${nameCharacters})${pattern}(?!${nameCharacters})`;
	const oldName = escape(name);
	// A repeat preview must not turn "Jane Smith" into "Jane Smith Smith".
	const alreadyCorrect = new RegExp(whole(oldName), "u").test(replacement)
		? `${whole(escape(replacement))}|`
		: "";
	// Leave URLs, Markdown link destinations and inline code alone.
	return new RegExp(
		"`+[^`\\n]*`+|\\]\\([^\\n)]*\\)|(?:https?://|mailto:|www\\.)[^\\s<>]+|" +
			alreadyCorrect +
			whole(`(${oldName})`),
		"gu",
	);
}

export function correctText(
	text: string,
	matcher: RegExp,
	replacement: string,
) {
	return text.replace(matcher, (value, name) => (name ? replacement : value));
}

// Match across adjacent runs so formatting does not hide a name or create a
// false word boundary. New text takes the marks of the first replaced letter.
function correctRuns(
	runs: TextRun[],
	matcher: RegExp,
	replacement: string,
	changes: Change[],
) {
	const before = runs.map((run) => run.text).join("");
	const matches = [...before.matchAll(matcher)].filter((match) => match[1]);
	if (!matches.length) return runs;
	changes.push({ before, after: correctText(before, matcher, replacement) });
	let start = 0;
	let matchIndex = 0;
	return runs.flatMap((run) => {
		const end = start + run.text.length;
		let cursor = start;
		let text = "";
		let match = matches[matchIndex];
		while (match && match.index < end) {
			const matchEnd = match.index + match[0].length;
			if (match.index >= cursor)
				text +=
					run.text.slice(cursor - start, match.index - start) + replacement;
			cursor = matchEnd;
			if (matchEnd > end) break;
			matchIndex += 1;
			match = matches[matchIndex];
		}
		text += run.text.slice(cursor - start);
		start = end;
		return text ? [{ ...run, text }] : [];
	});
}

export function correctSummary<
	T extends { kind: string; file?: unknown; richText: OsRichTextDocument },
>(content: T, matcher: RegExp, replacement: string) {
	if (content.kind !== "document" || content.file) throw new Error("document");
	const changes: Change[] = [];
	function walk(node: OsRichTextNode): OsRichTextNode {
		if (!node.content) return node;
		const children: OsRichTextNode[] = [];
		let runs: TextRun[] = [];
		for (const child of node.content) {
			if (child.type === "text" && typeof child.text === "string") {
				runs.push({ ...child, text: child.text });
			} else {
				children.push(
					...correctRuns(runs, matcher, replacement, changes),
					walk(child),
				);
				runs = [];
			}
		}
		children.push(...correctRuns(runs, matcher, replacement, changes));
		return { ...node, content: children };
	}
	const richText = {
		...content.richText,
		content: content.richText.content.map(walk),
	};
	return {
		changes,
		// The Output writer rebuilds the semantic blocks from the rich text.
		content: { ...content, blocks: [], richText, parseMarkdown: false },
	};
}
