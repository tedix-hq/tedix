/**
 * Styles Markdown where it is typed. The text itself never changes: marks are
 * hidden until the caret or selection reaches what they format.
 */

import { syntaxTree } from "@codemirror/language";
import type { Range } from "@codemirror/state";
import {
	Decoration,
	type DecorationSet,
	type EditorView,
	ViewPlugin,
	type ViewUpdate,
	WidgetType,
} from "@codemirror/view";

class Bullet extends WidgetType {
	toDOM() {
		const bullet = document.createElement("span");
		bullet.className = "cm-md-bullet";
		bullet.textContent = "•";
		return bullet;
	}
}

const bullet = Decoration.replace({ widget: new Bullet() });
const hidden = Decoration.replace({});
const marker = Decoration.mark({ class: "cm-md-marker" });
const INLINE: Record<string, Decoration> = {
	StrongEmphasis: Decoration.mark({ class: "cm-md-strong" }),
	Emphasis: Decoration.mark({ class: "cm-md-emphasis" }),
	Strikethrough: Decoration.mark({ class: "cm-md-strike" }),
	InlineCode: Decoration.mark({ class: "cm-md-code" }),
};
const INLINE_MARKS = ["EmphasisMark", "StrikethroughMark", "CodeMark"];

export function markdownDecorations(view: EditorView): DecorationSet {
	const { state } = view;
	const { doc } = state;
	const ranges: Range<Decoration>[] = [];
	/** The caret or selection is at this text, so its marks show. */
	const touched = (from: number, to: number) =>
		view.hasFocus &&
		state.selection.ranges.some(
			(range) => range.from <= to && range.to >= from,
		);
	const touchedLine = (pos: number) => {
		const line = doc.lineAt(pos);
		return touched(line.from, line.to);
	};
	const lines = (from: number, to: number, className: string) => {
		const last = doc.lineAt(to).number;
		for (let n = doc.lineAt(from).number; n <= last; n++)
			ranges.push(
				Decoration.line({ class: className }).range(doc.line(n).from),
			);
	};
	/** A mark with the space after it. */
	const markEnd = (to: number) =>
		doc.sliceString(to, to + 1) === " " ? to + 1 : to;
	for (const visible of view.visibleRanges) {
		syntaxTree(state).iterate({
			from: visible.from,
			to: visible.to,
			enter: ({ name, from, to, node }) => {
				const heading = /^(?:ATX|Setext)Heading(\d)$/u.exec(name);
				if (heading) lines(from, to, `cm-md-heading cm-md-h${heading[1]}`);
				const inline = INLINE[name];
				if (inline) {
					ranges.push(inline.range(from, to));
					const show = touched(from, to);
					for (const child of INLINE_MARKS.flatMap((mark) =>
						node.getChildren(mark),
					))
						ranges.push((show ? marker : hidden).range(child.from, child.to));
					return;
				}
				if (name === "HeaderMark") {
					const atx = node.parent?.name.startsWith("ATX");
					// A lone `#` stays visible until there is a heading to show.
					const end = markEnd(to);
					ranges.push(
						(!atx || end === to || touchedLine(from) ? marker : hidden).range(
							from,
							end,
						),
					);
				} else if (name === "Blockquote") lines(from, to, "cm-md-quote");
				else if (name === "QuoteMark")
					ranges.push(
						(touchedLine(from) ? marker : hidden).range(from, markEnd(to)),
					);
				else if (name === "ListMark") {
					const unordered = /^[-*+]$/u.test(doc.sliceString(from, to));
					const task = node.nextSibling?.name === "Task";
					ranges.push(
						(unordered && !task && !touched(from, to + 1)
							? bullet
							: marker
						).range(from, to),
					);
				} else if (name === "TaskMarker") ranges.push(marker.range(from, to));
				else if (name === "HorizontalRule") ranges.push(marker.range(from, to));
				else if (name === "FencedCode" || name === "CodeBlock") {
					lines(from, to, "cm-md-codeblock");
					ranges.push(
						Decoration.line({ class: "cm-md-codeblock-start" }).range(
							doc.lineAt(from).from,
						),
						Decoration.line({ class: "cm-md-codeblock-end" }).range(
							doc.lineAt(to).from,
						),
					);
					for (const child of [
						...node.getChildren("CodeMark"),
						...node.getChildren("CodeInfo"),
					])
						ranges.push(marker.range(child.from, child.to));
					return false;
				}
				return;
			},
		});
	}
	return Decoration.set(
		ranges.filter(({ from, to, value }) => from < to || value.point),
		true,
	);
}

export const markdownPreview = ViewPlugin.fromClass(
	class {
		decorations: DecorationSet;
		constructor(view: EditorView) {
			this.decorations = markdownDecorations(view);
		}
		update(update: ViewUpdate) {
			if (
				update.docChanged ||
				update.selectionSet ||
				update.focusChanged ||
				update.viewportChanged ||
				syntaxTree(update.startState) !== syntaxTree(update.state)
			)
				this.decorations = markdownDecorations(update.view);
		}
	},
	{ decorations: (plugin) => plugin.decorations },
);
