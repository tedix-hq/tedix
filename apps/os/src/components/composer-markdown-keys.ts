/**
 * Enter sends except inside a code block. Shift+Enter continues a list or
 * quote, and Tab nests it.
 */

import {
	indentLess,
	indentMore,
	insertNewline,
	insertNewlineKeepIndent,
} from "@codemirror/commands";
import { insertNewlineContinueMarkupCommand } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState, Line } from "@codemirror/state";
import type { Command, EditorView } from "@codemirror/view";

type Node = ReturnType<typeof syntaxTree>["topNode"];

export function markdownTree(state: EditorState) {
	return ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
}

const FENCE = /^\s*(?:>\s?)*\s*(`{3,}|~{3,})/u;

/** The fenced code block around a position, and where the position is in it. */
function codeBlockAt(state: EditorState, pos: number) {
	const tree = markdownTree(state);
	let node: Node | null = tree.resolveInner(pos, -1);
	while (node && node.name !== "FencedCode") node = node.parent;
	if (!node) {
		node = tree.resolveInner(pos, 1);
		while (node && node.name !== "FencedCode") node = node.parent;
	}
	if (!node) return null;
	const open = state.doc.lineAt(node.from);
	const last = state.doc.lineAt(node.to);
	const closed =
		node.getChildren("CodeMark").length > 1 && last.number > open.number;
	const line = state.doc.lineAt(pos);
	const where =
		line.number === open.number
			? "opening"
			: closed && line.number === last.number
				? "closing"
				: "inside";
	return { open, last, line, closed, where } as const;
}

/**
 * The bare fence left over when someone types the closing ``` themselves above
 * the one added for them.
 */
function danglingFence(state: EditorState, closing: Line): Line | null {
	if (closing.number === state.doc.lines) return null;
	const next = state.doc.line(closing.number + 1);
	if (next.text.trim() !== closing.text.trim()) return null;
	return state.sliceDoc(next.to).trim() ? null : next;
}

/** Enter belongs to the code block, so it must not send the message. */
export function enterStaysInEditor(state: EditorState): boolean {
	const { main } = state.selection;
	const block = codeBlockAt(state, main.head);
	if (!block) return false;
	if (block.where !== "closing") return true;
	return danglingFence(state, block.line) !== null;
}

function enterInCodeBlock(view: EditorView): boolean {
	const { state } = view;
	const { main } = state.selection;
	const block = codeBlockAt(state, main.head);
	if (!block) return false;
	const { line, open, closed, where } = block;
	const atEnd = main.empty && main.head === line.to;
	if (where === "opening") {
		// A fence just typed gets its closing fence, with the caret between.
		if (!atEnd || closed || state.sliceDoc(line.to).trim())
			return insertNewline(view);
		const fence = FENCE.exec(open.text)?.[1];
		if (!fence) return insertNewline(view);
		const prefix = open.text.slice(0, open.text.indexOf(fence));
		view.dispatch({
			changes: {
				from: main.head,
				to: state.doc.length,
				insert: `\n${prefix}\n${prefix}${fence}`,
			},
			selection: { anchor: main.head + 1 + prefix.length },
			scrollIntoView: true,
			userEvent: "input",
		});
		return true;
	}
	if (where === "closing") {
		const dangling = atEnd ? danglingFence(state, line) : null;
		if (!dangling) return insertNewline(view);
		// Typing the closing fence leaves the block.
		view.dispatch({
			changes: { from: line.to, to: state.doc.length, insert: "\n" },
			selection: { anchor: line.to + 1 },
			scrollIntoView: true,
			userEvent: "input",
		});
		return true;
	}
	// Two blank lines at the end of the block, then Enter, leave it.
	if (closed && atEnd && !line.text.trim() && line.number - 1 > open.number) {
		const before = state.doc.line(line.number - 1);
		if (!before.text.trim() && line.number + 1 === block.last.number) {
			const fence = state.sliceDoc(block.last.from, block.last.to);
			const insert = `\n${fence}\n`;
			view.dispatch({
				changes: {
					from: before.from - 1,
					to: block.last.to,
					insert,
				},
				selection: { anchor: before.from - 1 + insert.length },
				scrollIntoView: true,
				userEvent: "input",
			});
			return true;
		}
	}
	// Inside a quote each code line carries the quote's mark.
	const quote = /^(?:\s*>[ \t]?)+/u.exec(open.text)?.[0];
	if (!quote) return insertNewlineKeepIndent(view);
	const spaces = /^[ \t]*/u.exec(line.text.slice(quote.length))![0];
	view.dispatch(state.replaceSelection(`\n${quote}${spaces}`), {
		scrollIntoView: true,
		userEvent: "input",
	});
	return true;
}

const continueMarkup = insertNewlineContinueMarkupCommand({
	nonTightLists: false,
});

/** Enter on an empty quoted line leaves that level of the quote. */
function leaveQuote(view: EditorView): boolean {
	const { state } = view;
	const { main } = state.selection;
	const line = state.doc.lineAt(main.head);
	const quote = /^((?:\s*>[ \t]?)*?)\s*>[ \t]*$/u.exec(line.text);
	if (!main.empty || main.head !== line.to || !quote) return false;
	view.dispatch({
		changes: { from: line.from, to: line.to, insert: quote[1] },
		selection: { anchor: line.from + quote[1]!.length },
		scrollIntoView: true,
		userEvent: "delete",
	});
	return true;
}

/** A new line that carries on the list, quote or code block it is in. */
export const newLine: Command = (view) =>
	!view.state.readOnly &&
	(enterInCodeBlock(view) ||
		leaveQuote(view) ||
		continueMarkup(view) ||
		insertNewline(view));

const ITEM = /^((?:\s*>\s?)*)([ \t]*)([-*+]|\d{1,9}[.)])(\s+)/u;
const QUOTE = /^\s*>/u;

function selectedLines(state: EditorState): Line[] {
	const { main } = state.selection;
	const last = state.doc.lineAt(main.to);
	const lines: Line[] = [];
	for (let n = state.doc.lineAt(main.from).number; n <= last.number; n++)
		lines.push(state.doc.line(n));
	return lines;
}

/** The number an ordered item takes at its new depth. */
function numberAt(
	state: EditorState,
	line: Line,
	quote: string,
	indent: number,
) {
	for (let n = line.number - 1; n > 0; n--) {
		const item = ITEM.exec(state.doc.line(n).text);
		if (!item || item[1] !== quote || item[2]!.length < indent) break;
		if (item[2]!.length === indent)
			return /^\d/u.test(item[3]!) ? Number.parseInt(item[3]!, 10) + 1 : 1;
	}
	return 1;
}

/** Tab and Shift+Tab; anywhere else Tab still moves to the next control. */
export function indent(direction: "in" | "out"): Command {
	return (view) => {
		const { state } = view;
		if (state.readOnly) return false;
		const block = codeBlockAt(state, state.selection.main.head);
		if (block?.where === "inside")
			return (direction === "in" ? indentMore : indentLess)(view);
		const lines = selectedLines(state);
		const items = lines.map((line) => ITEM.exec(line.text));
		if (items.every((item) => !item)) {
			if (!lines.every((line) => QUOTE.test(line.text))) return false;
			const changes = lines.flatMap((line): ChangeSpec[] => {
				if (direction === "in") return [{ from: line.from, insert: "> " }];
				const mark = /^\s*>\s?/u.exec(line.text)![0];
				return [{ from: line.from, to: line.from + mark.length }];
			});
			view.dispatch({ changes, userEvent: "input.indent" });
			return true;
		}
		const changes = lines.flatMap((line, index): ChangeSpec[] => {
			const item = items[index];
			if (!item) return [];
			const [, quote, spaces, marker, gap] = item;
			const step = marker!.length + 1;
			const depth =
				direction === "in"
					? spaces!.length + step
					: Math.max(0, spaces!.length - step);
			if (depth === spaces!.length) return [];
			const ordered = /^(\d+)([.)])$/u.exec(marker!);
			const nextMarker = ordered
				? `${numberAt(state, line, quote!, depth)}${ordered[2]}`
				: marker;
			return [
				{
					from: line.from + quote!.length,
					to: line.from + quote!.length + spaces!.length + marker!.length,
					insert: `${" ".repeat(depth)}${nextMarker}${gap ? "" : " "}`,
				},
			];
		});
		view.dispatch({ changes, userEvent: "input.indent" });
		return true;
	};
}

const PAIRS: Record<string, string> = {
	"*": "*",
	_: "_",
	"`": "`",
	"~": "~",
	"(": ")",
	"[": "]",
	"{": "}",
	'"': '"',
	"'": "'",
};

/** A bracket or mark typed over selected text goes around it. */
export function wrapSelection(view: EditorView, text: string): boolean {
	const { main } = view.state.selection;
	const close = PAIRS[text];
	if (view.state.readOnly || main.empty || !close) return false;
	view.dispatch({
		changes: [
			{ from: main.from, insert: text },
			{ from: main.to, insert: close },
		],
		selection: { anchor: main.anchor + 1, head: main.head + 1 },
		userEvent: "input.type",
	});
	return true;
}
