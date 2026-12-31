import { Extension, type Attribute, type Editor } from "@tiptap/core";
import { Fragment, type Node as DocNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import {
	documentCellFill,
	documentSpacing,
	documentSpacingCss,
} from "@tedix/api-contract/utils/os-document-html";
import { INDENT_STEP_PX, MAX_INDENT } from "./indent";

/**
 * Document formatting that StarterKit does not carry: the Title paragraph
 * style, block indentation outside lists, and the font and size choices.
 *
 * Both attributes default to null so an untouched document serializes exactly
 * as before; the HTML and Word exports read the same attributes.
 */

const INDENTABLE = ["paragraph", "heading", "codeBlock"];

function canMoveDocumentBlock(editor: Editor, direction: -1 | 1): boolean {
	const { $from, $to } = editor.state.selection;
	const index = $from.index(0);
	return (
		editor.isEditable &&
		$to.index(0) === index &&
		index + direction >= 0 &&
		index + direction < editor.state.doc.childCount
	);
}

/** Move the complete top-level block, preserving its nested nodes and marks. */
export function moveDocumentBlock(editor: Editor, direction: -1 | 1): boolean {
	if (!canMoveDocumentBlock(editor, direction)) return false;
	const { doc, selection, tr } = editor.state;
	const index = selection.$from.index(0);
	const node = doc.child(index),
		adjacent = doc.child(index + direction);
	let start = 0;
	for (let i = 0; i < index; i++) start += doc.child(i).nodeSize;
	const from = direction === -1 ? start - adjacent.nodeSize : start;
	tr.replaceWith(
		from,
		from + node.nodeSize + adjacent.nodeSize,
		direction === -1 ? [node, adjacent] : [adjacent, node],
	);
	const offset = direction * adjacent.nodeSize;
	tr.setSelection(
		TextSelection.between(
			tr.doc.resolve(selection.from + offset),
			tr.doc.resolve(selection.to + offset),
		),
	);
	editor.view.dispatch(tr.scrollIntoView());
	editor.view.focus();
	return true;
}

/** Where top-level block `index` starts in the document. */
export function documentBlockStart(editor: Editor, index: number): number {
	let start = 0;
	for (let i = 0; i < index; i++) start += editor.state.doc.child(i).nodeSize;
	return start;
}

/** A duplicate keeps formatting, but links still belong to the original heading. */
export function copyDocumentNode(node: DocNode): DocNode {
	if (node.type.name === "heading" && node.attrs.headingId)
		return node.type.create(
			{ ...node.attrs, headingId: null },
			node.content,
			node.marks,
		);
	return node.childCount
		? node.copy(Fragment.fromArray(node.children.map(copyDocumentNode)))
		: node;
}

/** Put a copy of top-level block `index` right after it, and the caret in it. */
export function duplicateDocumentBlock(editor: Editor, index: number): boolean {
	const { doc } = editor.state;
	if (!editor.isEditable || index < 0 || index >= doc.childCount) return false;
	const node = doc.child(index),
		end = documentBlockStart(editor, index) + node.nodeSize;
	const tr = editor.state.tr.insert(end, copyDocumentNode(node));
	tr.setSelection(TextSelection.near(tr.doc.resolve(end + 1)));
	editor.view.dispatch(tr.scrollIntoView());
	editor.view.focus();
	return true;
}

export const DocumentFormatting = Extension.create({
	name: "documentFormatting",
	addGlobalAttributes() {
		return [
			{
				types: ["heading"],
				attributes: {
					...Object.fromEntries(
						(["before", "after"] as const).map((edge) => {
							const key = `${edge}Twips`;
							const data = `data-space-${edge}`;
							return [
								key,
								{
									default: null,
									keepOnSplit: false,
									parseHTML: (
										element: Parameters<NonNullable<Attribute["parseHTML"]>>[0],
									) => {
										const raw = element.getAttribute(data);
										return raw === null
											? null
											: (documentSpacing(Number(raw)) ?? null);
									},
									renderHTML: (attributes: Record<string, unknown>) => {
										const style = documentSpacingCss(attributes[key], edge);
										return style
											? { [data]: String(attributes[key]), style }
											: {};
									},
								},
							];
						}),
					),
					headingId: {
						default: null,
						rendered: false,
						parseHTML: () => null,
						keepOnSplit: false,
					},
					variant: {
						default: null,
						parseHTML: (element) =>
							element.classList.contains("doc-title") ? "title" : null,
						renderHTML: (attributes) =>
							attributes.variant === "title" ? { class: "doc-title" } : {},
					},
				},
			},
			{
				types: ["tableCell", "tableHeader"],
				attributes: {
					cellFill: {
						default: null,
						parseHTML: (element) =>
							documentCellFill(element.getAttribute("data-cell-fill")) ?? null,
						renderHTML: ({ cellFill }) => {
							const fill = documentCellFill(cellFill);
							return fill
								? { "data-cell-fill": fill, style: `background-color:${fill}` }
								: {};
						},
					},
				},
			},
			{
				types: ["paragraph"],
				attributes: {
					/** The line under a picture that says what it shows. */
					caption: {
						default: null,
						// The next line is ordinary text again.
						keepOnSplit: false,
						parseHTML: (element) =>
							/\b(?:doc-caption|MsoCaption)\b/.test(element.className) || null,
						renderHTML: ({ caption }) =>
							caption ? { class: "doc-caption" } : {},
					},
				},
			},
			{
				types: INDENTABLE,
				attributes: {
					indent: {
						default: null,
						parseHTML: (element) => {
							const px = Number.parseFloat(element.style.marginLeft);
							const level = Math.round(px / INDENT_STEP_PX);
							return level > 0 ? Math.min(level, MAX_INDENT) : null;
						},
						renderHTML: (attributes) =>
							attributes.indent
								? {
										style: `margin-left:${Number(attributes.indent) * INDENT_STEP_PX}px`,
									}
								: {},
					},
				},
			},
		];
	},
});

export type DocumentStyle =
	| "paragraph"
	| "title"
	| "1"
	| "2"
	| "3"
	| "quote"
	| "code";

export function currentDocumentStyle(editor: Editor): DocumentStyle {
	if (editor.isActive("codeBlock")) return "code";
	if (editor.isActive("heading", { level: 1, variant: "title" }))
		return "title";
	for (const level of [1, 2, 3] as const) {
		if (editor.isActive("heading", { level }))
			return String(level) as DocumentStyle;
	}
	if (editor.isActive("blockquote")) return "quote";
	return "paragraph";
}

export function applyDocumentStyle(editor: Editor, style: DocumentStyle) {
	const chain = editor.chain().focus();
	if (style !== "quote" && editor.isActive("blockquote"))
		chain.unsetBlockquote();
	switch (style) {
		case "title":
			chain
				.setHeading({ level: 1 })
				.updateAttributes("heading", { variant: "title" });
			break;
		case "1":
		case "2":
		case "3":
			chain
				.setHeading({ level: Number(style) as 1 | 2 | 3 })
				.updateAttributes("heading", { variant: null });
			break;
		case "quote":
			chain.setParagraph();
			if (!editor.isActive("blockquote")) chain.setBlockquote();
			break;
		case "code":
			chain.setCodeBlock();
			break;
		default:
			chain.setParagraph().updateAttributes("paragraph", { caption: null });
	}
	chain.run();
}
