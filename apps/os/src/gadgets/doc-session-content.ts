import type {
	OsRichTextDocument,
	OsRichTextNode,
} from "@tedix/api-contract/schemas/os-output-document";
import { migrateDocumentColors } from "@tedix/api-contract/utils/os-document-colors";
import { savedText } from "@tedix/document-model/saved";
import { carrySuggestions } from "@tedix/document-model/suggestions";
import { addition, stepsBetween } from "@tedix/document-model/steps";
import type { DocumentContent } from "./doc-client-types";
import { blocksFromRichText, type Editor } from "./doc-engine";

export type DocNode = Editor["state"]["doc"];

export function createDocSessionContent(
	page: HTMLElement,
	getEditor: () => Editor | undefined,
	getDraft: () => DocumentContent | undefined,
	controls: () => void,
) {
	/** The document as it is on screen, in the shape a save sends. */
	const snapshot = () => withText(getEditor()!.state.doc);
	const withBlocks = (content: DocumentContent): DocumentContent => ({
		...content,
		blocks: blocksFromRichText(content.richText!),
	});
	/** The document with this as its text, in the shape a save sends. */
	const withText = (doc: DocNode): DocumentContent =>
		withBlocks({
			...getDraft()!,
			...savedText(doc, getDraft()!),
		});
	const nodesOf = (doc: DocNode): OsRichTextNode[] =>
		(doc.toJSON() as OsRichTextDocument).content;
	const docOf = (content: OsRichTextNode[]): DocNode =>
		getEditor()!.schema.nodeFromJSON({ type: "doc", content });
	/** Check that this editor can show and keep everything in a document. */
	function check(content: DocumentContent): DocNode {
		const text = checkText(content.richText);
		if (!content.suggested) return text;
		let suggested: DocNode;
		try {
			suggested = checkText(content.suggested);
		} catch {
			return text;
		}
		return carrySuggestions(suggested, text);
	}
	function checkText(richText: OsRichTextDocument): DocNode {
		const source = migrateDocumentColors(richText);
		const { nodes, marks } = getEditor()!.schema;
		const known = (
			part: { type: string; attrs?: Record<string, unknown> },
			types: Record<string, { spec: { attrs?: object } }>,
		) => {
			const type = types[part.type];
			if (
				!type ||
				Object.keys(part.attrs ?? {}).some(
					(key) => !(key in (type.spec.attrs ?? {})),
				)
			)
				throw new Error(
					"This document uses formatting this editor cannot preserve. Its saved content has not changed.",
				);
		};
		const validate = (list: OsRichTextNode[]) => {
			for (const node of list) {
				known(node, nodes);
				for (const mark of node.marks ?? []) known(mark, marks);
				if (node.content) validate(node.content);
			}
		};
		validate(source.content);
		const node = getEditor()!.schema.nodeFromJSON(
			source.content.length
				? source
				: { type: "doc" as const, content: [{ type: "paragraph" }] },
		);
		node.check();
		return node;
	}
	/**
	 * Put a document on screen by changing only the part that differs, as a
	 * change that undo skips. The caret, the selection and the text in view stay
	 * where they are. With `edit` it is the person's own change instead: it saves and can be
	 * undone.
	 */
	function show(next: DocNode, edit = false, commonBase?: DocNode) {
		const { state, view } = getEditor()!,
			before = state.doc.content;
		// Small steps, so what others change meanwhile stays.
		const smallSteps = () => {
			const { tr } = state;
			for (const step of stepsBetween(state.doc, next)) tr.step(step);
			return tr;
		};
		if (edit) {
			view.dispatch(smallSteps());
			return controls();
		}
		let start = before.findDiffStart(next.content);
		if (start === null) return;
		let { a, b } = before.findDiffEnd(next.content)!;
		const overlap = start - Math.min(a, b);
		if (overlap > 0) {
			a += overlap;
			b += overlap;
		}
		if (commonBase && start === a) {
			const local = addition(commonBase, state.doc);
			// Two appends may start with the same space. A snapshot diff can then
			// place the peer's words *inside* the local insertion, where Undo
			// would delete them. Prefer the local insertion's boundary when it
			// gives exactly the same merged document.
			if (local && local.at < start && start < local.at + local.size) {
				const end = local.at + (b - a);
				const insert = state.tr.replace(
					local.at,
					local.at,
					next.slice(local.at, end),
				);
				if (insert.doc.eq(next)) {
					start = a = local.at;
					b = end;
				}
			}
		}
		const quiet = <T extends { setMeta(key: string, value: unknown): T }>(
			step: T,
		) => step.setMeta("addToHistory", false).setMeta("preventUpdate", true);
		let anchor = state.selection.head,
			top: number | undefined;
		try {
			const box = page.getBoundingClientRect();
			anchor =
				view.posAtCoords({ left: box.left + box.width / 2, top: 80 })?.pos ??
				anchor;
			// Text that is itself being replaced cannot hold the view in place.
			if (anchor < start || anchor > a) top = view.coordsAtPos(anchor).top;
		} catch {
			// Nothing is laid out yet, so there is no position to keep.
		}
		try {
			// Replacing one range across table rows can put the rest of the text
			// inside a cell, without an error.
			const whole = state.tr.replace(start, a, next.slice(start, b));
			const change = quiet(whole.doc.eq(next) ? whole : smallSteps());
			anchor = change.mapping.map(anchor);
			view.dispatch(change);
		} catch {
			quiet(
				getEditor()!.chain().setContent(next.toJSON(), { emitUpdate: false }),
			).run();
			top = undefined;
		}
		try {
			if (top !== undefined) scrollBy(0, view.coordsAtPos(anchor).top - top);
		} catch {
			// As above.
		}
		controls();
	}

	return { snapshot, withText, nodesOf, docOf, check, show };
}
