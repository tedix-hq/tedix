import { TextSelection } from "@tiptap/pm/state";
import { MAX_INDENT } from "@tedix/document-model/indent";
import type { Editor } from "./doc-engine";

/** Start a new page at the caret, or after the list or table it is in. */
export function insertPageBreak(editor: Editor): boolean {
	if (!editor.isEditable) return false;
	const { state, view } = editor;
	const { schema } = state;
	const tr = state.tr.deleteSelection();
	const { $from } = tr.selection;
	let at = $from.pos;
	if ($from.depth) {
		const middle =
			$from.depth === 1 &&
			$from.parentOffset > 0 &&
			$from.parentOffset < $from.parent.content.size;
		if (middle) {
			tr.split(at);
			at += 1;
		} else
			at =
				$from.depth === 1 && !$from.parentOffset && $from.parent.content.size
					? $from.before(1)
					: $from.after(1);
	}
	tr.insert(at, schema.nodes.pageBreak!.create());
	const next = tr.doc.resolve(at + 1);
	if (!next.nodeAfter?.isTextblock)
		tr.insert(at + 1, schema.nodes.paragraph!.create());
	tr.setSelection(TextSelection.create(tr.doc, at + 2));
	view.dispatch(tr.scrollIntoView());
	view.focus();
	return true;
}

/** A line typed as "| a | b |" becomes a table when Enter is pressed after it. */
export function tableFromTypedLine(editor: Editor): boolean {
	const { state, view } = editor;
	const { $from, empty } = state.selection;
	const line = $from.parent;
	if (
		!editor.isEditable ||
		!empty ||
		$from.depth !== 1 ||
		line.type.name !== "paragraph" ||
		$from.parentOffset !== line.content.size
	)
		return false;
	const typed = /^\s*\|(.+)\|\s*$/.exec(line.textContent)?.[1]?.split("|");
	if (!typed || typed.length < 2 || !typed.some((name) => name.trim()))
		return false;
	const { table, tableRow, tableHeader, tableCell, paragraph } =
		state.schema.nodes;
	const cell = (type: typeof tableCell, text = "") =>
		type!.create(
			null,
			paragraph!.create(null, text ? state.schema.text(text) : null),
		);
	const head = tableRow!.create(
		null,
		typed.map((name) => cell(tableHeader, name.trim())),
	);
	const body = tableRow!.create(
		null,
		typed.map(() => cell(tableCell)),
	);
	const from = $from.before(1);
	const tr = state.tr.replaceWith(
		from,
		$from.after(1),
		table!.create(null, [head, body]),
	);
	// Into the first empty cell: table, row and cell each open one position.
	tr.setSelection(TextSelection.near(tr.doc.resolve(from + head.nodeSize + 4)));
	view.dispatch(tr.scrollIntoView());
	return true;
}

/** Move a list line one level, or the selected blocks one step from the margin. */
export function indentBlocks(editor: Editor, step: 1 | -1): boolean {
	for (const item of ["listItem", "taskItem"])
		if (editor.isActive(item))
			return step > 0
				? editor.commands.sinkListItem(item)
				: editor.commands.liftListItem(item);
	const { tr, selection } = editor.state;
	tr.doc.nodesBetween(selection.from, selection.to, (node, pos) => {
		if (!("indent" in node.attrs)) return;
		const indent = Math.max(
			0,
			Math.min(MAX_INDENT, (Number(node.attrs.indent) || 0) + step),
		);
		tr.setNodeAttribute(pos, "indent", indent || null);
		return false;
	});
	if (tr.docChanged) editor.view.dispatch(tr);
	return true;
}
