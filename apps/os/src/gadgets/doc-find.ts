import { Extension } from "@tiptap/core";
import type { Node as DocNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Editor } from "./doc-engine";
import { editorIcon } from "./editor-icons";

type Match = { from: number; to: number };
type Query = { text: string; matchCase: boolean };
type FindState = {
	query: Query;
	matches: Match[];
	current: number;
	shown: DecorationSet;
};
const findKey = new PluginKey<FindState>("find");
const NOTHING: FindState = {
	query: { text: "", matchCase: false },
	matches: [],
	current: -1,
	shown: DecorationSet.empty,
};

/** Every place the words stand, in reading order. A match stays inside one block. */
export function findInDocument(doc: DocNode, query: Query): Match[] {
	if (!query.text) return [];
	const pattern = new RegExp(
		query.text
			.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
			.replace(/ /g, "[ \u00a0]"),
		query.matchCase ? "gu" : "giu",
	);
	const matches: Match[] = [];
	doc.descendants((node, pos) => {
		if (!node.isTextblock) return;
		// Pictures and line breaks take one position, as they do in the document.
		const text = node.textBetween(0, node.content.size, "", "\ufffc");
		for (const { index, 0: found } of text.matchAll(pattern))
			matches.push({
				from: pos + 1 + index,
				to: pos + 1 + index + found.length,
			});
		return false;
	});
	return matches;
}

/** Marks the matches while the find bar is open. The document does not change. */
export const DocFind = Extension.create({
	name: "find",
	addProseMirrorPlugins: () => [
		new Plugin<FindState>({
			key: findKey,
			state: {
				init: () => NOTHING,
				apply(tr, old) {
					const meta = tr.getMeta(findKey) as
						| { query?: Query; current?: number }
						| undefined;
					if (!meta && (!tr.docChanged || !old.query.text)) return old;
					const query = meta?.query ?? old.query;
					if (!query.text) return NOTHING;
					const matches =
						meta?.query || tr.docChanged
							? findInDocument(tr.doc, query)
							: old.matches;
					const current = Math.min(
						meta?.current ?? old.current,
						matches.length - 1,
					);
					return {
						query,
						matches,
						current,
						shown: DecorationSet.create(
							tr.doc,
							matches.map(({ from, to }, index) =>
								Decoration.inline(from, to, {
									class: index === current ? "doc-found on" : "doc-found",
								}),
							),
						),
					};
				},
			},
			props: { decorations: (state) => findKey.getState(state)?.shown },
		}),
	],
});

/** The find and replace bar under the toolbar. */
export function mountDocFind(context: {
	bar: HTMLElement;
	editor: Editor | undefined;
}) {
	const { bar } = context;
	const field = (label: string) => {
		const node = document.createElement("input");
		node.type = "text";
		node.placeholder = label;
		node.setAttribute("aria-label", label);
		return node;
	};
	const button = (label: string, action: () => void, icon = "") => {
		const node = document.createElement("button");
		node.type = "button";
		if (icon) {
			node.innerHTML = icon;
			node.title = label;
			node.setAttribute("aria-label", label);
		} else node.textContent = label;
		node.onmousedown = (event) => event.preventDefault();
		node.onclick = action;
		return node;
	};
	const find = field("Find in document"),
		replacement = field("Replace with"),
		count = document.createElement("span"),
		findRow = document.createElement("div"),
		replaceRow = document.createElement("div");
	count.setAttribute("role", "status");
	const state = () =>
		context.editor
			? (findKey.getState(context.editor.state) ?? NOTHING)
			: NOTHING;

	// How many "Replace all" changed, shown until the next search.
	let replaced = 0;
	function paint() {
		const { query, matches, current } = state();
		count.textContent = !query.text
			? ""
			: matches.length
				? `${current + 1} of ${matches.length}`
				: replaced
					? `${replaced} replaced`
					: "No results";
		for (const node of [previous, next, one, all])
			node.disabled = !matches.length;
	}
	/** Go to a match, wrapping at both ends, without taking focus from the bar. */
	function go(index: number) {
		const { editor } = context;
		const { matches } = state();
		if (!editor) return;
		const current = matches.length
			? (index + matches.length) % matches.length
			: -1;
		editor.view.dispatch(editor.state.tr.setMeta(findKey, { current }));
		paint();
		editor.view.dom
			.querySelector(".doc-found.on")
			?.scrollIntoView({ block: "center" });
	}
	function search() {
		const { editor } = context;
		if (!editor) return;
		const from = editor.state.selection.from;
		replaced = 0;
		const query = {
			text: find.value,
			matchCase: matchCase.getAttribute("aria-pressed") === "true",
		};
		editor.view.dispatch(editor.state.tr.setMeta(findKey, { query }));
		// Start with the match at or after the caret, as reading on would.
		const first = state().matches.findIndex((match) => match.to >= from);
		go(Math.max(0, first));
	}
	function replaceMatches(matches: Match[]) {
		const { editor } = context;
		if (!editor?.isEditable || !matches.length) return;
		const { tr } = editor.state;
		// From the end, so earlier positions stay right. One step to undo.
		for (const { from, to } of [...matches].reverse())
			replacement.value
				? tr.insertText(replacement.value, from, to)
				: tr.delete(from, to);
		editor.view.dispatch(tr);
	}
	const previous = button(
			"Previous match (⇧↵)",
			() => go(state().current - 1),
			editorIcon("up"),
		),
		next = button(
			"Next match (↵)",
			() => go(state().current + 1),
			editorIcon("down"),
		),
		matchCase = button("Match case", () => {
			matchCase.setAttribute(
				"aria-pressed",
				String(matchCase.getAttribute("aria-pressed") !== "true"),
			);
			search();
		}),
		close = button("Close", () => hide(), "×"),
		one = button("Replace", () => {
			const { matches, current } = state();
			const match = matches[current];
			if (!match) return;
			replaceMatches([match]);
			// Carry on after the new words, even if they contain what was looked for.
			const after = match.from + replacement.value.length;
			const following = state().matches.findIndex((item) => item.from >= after);
			go(Math.max(0, following));
		}),
		all = button("Replace all", () => {
			const { matches } = state();
			replaceMatches(matches);
			replaced = matches.length;
			paint();
		});
	matchCase.textContent = "Aa";
	matchCase.title = "Match case";
	matchCase.setAttribute("aria-label", "Match case");
	matchCase.setAttribute("aria-pressed", "false");
	findRow.append(find, count, matchCase, previous, next, close);
	replaceRow.append(replacement, one, all);
	bar.append(findRow, replaceRow);
	replaceRow.hidden = true;
	find.oninput = search;
	bar.onkeydown = (event) => {
		if (event.isComposing) return;
		if (event.key === "Escape") hide();
		else if (event.key === "Enter" && event.target === find)
			go(state().current + (event.shiftKey ? -1 : 1));
		else if (event.key === "Enter" && event.target === replacement) one.click();
		else return;
		event.preventDefault();
		event.stopPropagation();
	};
	function hide() {
		const { editor } = context;
		bar.hidden = true;
		if (!editor) return;
		const { matches, current } = state();
		const match = matches[current];
		const tr = editor.state.tr.setMeta(findKey, { query: NOTHING.query });
		// Leave the found words selected, ready to be typed over.
		if (match)
			tr.setSelection(TextSelection.create(tr.doc, match.from, match.to));
		editor.view.dispatch(tr);
		editor.view.focus();
	}
	return {
		get open() {
			return !bar.hidden;
		},
		step: (direction: 1 | -1) => go(state().current + direction),
		show(replace: boolean) {
			const { editor } = context;
			if (!editor) return;
			const { from, to } = editor.state.selection;
			const chosen = editor.state.doc.textBetween(from, to, "\n", "\n");
			if (bar.hidden && chosen && chosen.length <= 200 && !/\n/.test(chosen))
				find.value = chosen;
			bar.hidden = false;
			replaceRow.hidden =
				!editor.isEditable || !(replace || !replaceRow.hidden);
			search();
			find.focus();
			find.select();
		},
		/** The document changed under the open bar. */
		refresh: paint,
	};
}
